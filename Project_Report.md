# Search Typeahead System - Project Report

**Course:** HLD101 - High-Level Design  
**Assignment:** Search Typeahead System  
**Stack:** Node.js · Fastify · PostgreSQL 16 · Redis 7 (×3) · Vanilla JS  
**Dataset:** AOL Query Log (censored) - 94,240 queries

---

## Table of Contents

1. [System Overview](#1-system-overview)
2. [Architecture](#2-architecture)
3. [Component Design](#3-component-design)
   - 3.1 [PostgreSQL - Primary Store](#31-postgresql--primary-store)
   - 3.2 [In-Memory Trie - Prefix Index](#32-in-memory-trie--prefix-index)
   - 3.3 [Consistent Hash Ring](#33-consistent-hash-ring)
   - 3.4 [Distributed Cache (Redis ×3)](#34-distributed-cache-redis-3)
   - 3.5 [Batch Writer](#35-batch-writer)
   - 3.6 [Trending / Recency Engine](#36-trending--recency-engine)
4. [Dataset](#4-dataset)
5. [API Documentation](#5-api-documentation)
6. [Design Choices and Trade-offs](#6-design-choices-and-trade-offs)
7. [Performance Report](#7-performance-report)

---

## 1. System Overview

The system is a production-realistic search typeahead (autocomplete) backend. As a user types, it returns the top 10 matching queries sorted by either all-time popularity or a recency-aware score. Search submissions are recorded durably and influence future rankings without adding latency to the response.

**Key design constraints driving every decision:**

- Suggestion reads must be sub-millisecond - they fire on every keystroke.
- Write throughput can be high - many concurrent users submitting searches.
- Counts must be durable across restarts.
- The cache layer must be distributed across multiple independent nodes.

---

## 2. Architecture

```mermaid
graph TD
    Browser["Browser\n(Vanilla JS)"]

    subgraph DC["Docker Compose Stack"]
        App["Fastify App :3000"]
        Trie["In-Memory Trie\n(pre-sorted top-K per node)"]
        Buffer["Batch Buffer\nMap(query to delta)"]
        Ring["Consistent Hash Ring\n(MD5, 150 vnodes each)"]
        PG["PostgreSQL 16\n(source of truth)"]
        R0["redis-0 :6379"]
        R1["redis-1 :6380"]
        R2["redis-2 :6381"]
    end

    Browser -->|"GET /suggest\nGET /trending\nPOST /search"| App
    App -->|"prefix lookup O(1)"| Trie
    App -->|"key to node"| Ring
    Ring -->|"~33% of keys"| R0
    Ring -->|"~33% of keys"| R1
    Ring -->|"~33% of keys"| R2
    App -->|"add(query)"| Buffer
    Buffer -->|"flush every 5s or 100 items\none transaction"| PG
    PG -->|"startup: SELECT all rows"| Trie
```

### Request classification

| Path | Component chain | DB touched? |
|---|---|---|
| `GET /suggest` (cache hit) | Fastify → Hash Ring → Redis | Never |
| `GET /suggest` (cache miss) | Fastify → Hash Ring → Redis → Trie → Redis | Never |
| `POST /search` | Fastify → Batch Buffer | Never (async, later) |
| Batch flush | Batch Buffer → Postgres → Trie + Redis | Write only |
| Startup | Postgres → Trie | Read once |

**The hot path (suggest) never reads from Postgres.** The database is only written to, asynchronously, in batches.

### Startup sequence

```
1. ensureLoaded()       → INSERT 94,240 rows if table is empty (skipped on restart)
2. loadAllQueries()     → SELECT all rows → build in-memory Trie
3. DistributedCache()   → open ioredis connections to 3 Redis nodes
4. BatchWriter.start()  → set 5s flush interval
5. fastify.listen()     → serve API + static frontend
```

---

## 3. Component Design

### 3.1 PostgreSQL - Primary Store

**Schema:**

```sql
CREATE TABLE queries (
  query      TEXT PRIMARY KEY,
  count      BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_queries_count ON queries (count DESC);
```

**Three operations:**

| Function | SQL | Called when |
|---|---|---|
| `loadAllQueries()` | `SELECT query, count FROM queries` | Once at startup |
| `countQueries()` | `SELECT COUNT(*)` | Startup, to decide whether to load dataset |
| `applyBatch(deltas)` | Multi-row `INSERT … ON CONFLICT DO UPDATE count + delta` | Every batch flush |

The batch upsert is additive and idempotent:

```sql
INSERT INTO queries (query, count, updated_at)
VALUES ($1, $2, now()), ($3, $4, now()), ...
ON CONFLICT (query)
DO UPDATE SET count = queries.count + EXCLUDED.count, updated_at = now()
RETURNING query, count
```

`RETURNING query, count` gives back the new totals in the same round trip, so the Trie can be updated without a second query.

---

### 3.2 In-Memory Trie - Prefix Index

**Problem:** returning the top 10 completions for a prefix naively requires scanning all matching queries and sorting - O(n) per lookup, prohibitive for popular short prefixes like `"g"` with thousands of descendants.

**Solution:** each `TrieNode` stores a pre-sorted `topK` list of its best 10 completions. A lookup is: walk to the prefix node, return its list.

```
TrieNode {
  children: Map<char, TrieNode>
  topK:     [{ query, count }, ...]   ← pre-sorted desc, length ≤ 10
}
```

**Upsert algorithm** (`upsert(query, count)`):

1. Walk from root character by character, creating nodes as needed.
2. At **every ancestor node** (including root), call `_offer(node, query, count)`:
   - Remove stale entry for this query.
   - Insert at the correct sorted position (descending by count).
   - Trim to K=10.

**Why this is correct:** counts in this system only ever grow. When a query's count increases, removing its old entry and re-inserting at the new position is sufficient - no other entries need to move.

**Lookup** (`getTopK(prefix)`): walk to the prefix node → return a copy of `topK`. If any character in the prefix is missing, return `[]`. **O(|prefix|)**, effectively O(1) for short prefixes.

**Memory:** 94,240 queries → ~400,000 Trie nodes (characters are shared between queries with common prefixes). Each node carries at most 10 `{query, count}` entries. Total heap ≈ 150-180 MB, within the 2048 MB Docker limit.

---

### 3.3 Consistent Hash Ring

**Problem:** with 3 Redis nodes, key assignment must be stable and load-balanced. Simple modulo hashing (`hash(key) % N`) remaps nearly all keys when N changes - destroying the cache.

**Solution:** a 32-bit consistent hash ring (Ketama-style).

**Construction:**

- Each physical Redis node (`redis-0:6379`, `redis-1:6379`, `redis-2:6379`) is placed at **150 virtual positions** on a 32-bit ring.
- Each virtual node position is `MD5("redis-0:6379#0")` → first 4 bytes → `uint32`.
- All 450 points are sorted ascending.

**Key routing (`locate(key)`):**

```
1. h = MD5(key) → uint32
2. Binary-search the sorted ring for the first point ≥ h
3. If h > last point, wrap to index 0
4. Return the physical node owning that virtual position
```

**Virtual node count:** 3 physical nodes × 150 virtual nodes = 450 ring points. Empirically verified distribution: ~33% ± 3% per node over 30,000 keys. With 10 virtual nodes the variance exceeds 15%.

**Node failure/addition:** only the keys owned by ring segments adjacent to the affected node are remapped - approximately 1/N of the key space. Modulo hashing would remap ~(N-1)/N of all keys.

**Inspect live routing:** `GET /cache/debug?prefix=<prefix>&mode=base`

```json
{
  "key": "suggest:base:ball",
  "keyHash": 2847392810,
  "virtualNode": 73,
  "physicalNode": "redis-2:6379",
  "cacheStatus": "HIT",
  "ttlRemaining": 47
}
```

---

### 3.4 Distributed Cache (Redis ×3)

Each `DistributedCache` instance holds one `ioredis` client per physical node. All routing is done internally via the hash ring.

**Cache key format:**

| Key | Value | TTL |
|---|---|---|
| `suggest:base:<prefix>` | `[{query, count}, ...]` JSON | 60s |
| `suggest:trending:<prefix>` | `[{query, count, recentCount, score}, ...]` JSON | 10s |
| `trending:top` | Top-N trending list | 10s |
| `trend:b:<bucket_id>` | Redis Hash `{query: count, ...}` | ~3660s |

**Cache invalidation:** after every batch flush, the writer invalidates all `suggest:*` keys for every prefix of every affected query, on both modes, routed to the correct node:

```js
for (const query of deltas.keys()) {
  for (let i = 1; i <= query.length; i++) {
    keys.add(`suggest:base:${query.slice(0, i)}`);
    keys.add(`suggest:trending:${query.slice(0, i)}`);
  }
}
await cache.del([...keys]);   // grouped by node, parallel DEL
```

---

### 3.5 Batch Writer

**Problem:** writing to Postgres on every `POST /search` would create unbounded write pressure at high traffic and add DB latency to the response.

**Solution:** an in-memory `Map<query, delta>` buffer. `add(query)` increments the map and returns immediately. A flush writes all accumulated deltas in a single transaction.

**Flush triggers:** whichever fires first:
- Timer: every 5000ms (`FLUSH_INTERVAL_MS`)
- Size threshold: when the map reaches 100 distinct queries (`FLUSH_THRESHOLD`)

**Graceful shutdown:** `SIGTERM`/`SIGINT` call `batchWriter.stop()` → flushes before process exit.

**Failure isolation (critical correctness property):**

The DB upsert is additive (`count = count + delta`). If the DB commits but a subsequent step (Redis) fails:
- **Wrong approach:** requeue the deltas → next flush double-counts. Permanent data corruption.
- **Correct approach:** only requeue on DB failure. Post-DB steps (Trie refresh, trending record, cache invalidation) are **best-effort** - they self-heal:
  - Trie rebuilds from Postgres on restart.
  - Stale cache entries expire on TTL.
  - Trending buckets get backfilled on next flush.

```mermaid
flowchart TD
    IN["/search submissions"] --> BUF["Map&lt;query, delta&gt;\nin-memory buffer"]
    BUF -->|"5s timer OR 100 items"| SNAP["snapshot + reset buffer"]
    SNAP --> DB["STEP 1 - isolated\ndb.applyBatch\nINSERT ... ON CONFLICT DO UPDATE\ncount = count + delta"]
    DB -->|"failure - requeue"| BUF
    DB -->|"success"| POST["STEPS 2-4 - best-effort\nnever requeue"]
    POST --> T["trie.upsert()"]
    POST --> TR["trending.record()"]
    POST --> C["cache.del(affected keys)"]
```

---

### 3.6 Trending / Recency Engine

**Problem:** all-time popularity is stable but doesn't reflect current user behaviour. A query viral for 10 minutes should temporarily rank higher.

**Approach: time-bucketed Redis hashes**

The look-back window (1 hour) is divided into fixed-size buckets (1 per minute = 60 buckets). Each search increments a per-query field in the **current bucket**:

```
HINCRBY trend:b:<minute_id> "<query>" <delta>
EXPIRE  trend:b:<minute_id> 3660      ← window + one extra bucket
```

**Recent count for a query** = sum of its field across all 60 live bucket keys:

```
recent_count(q) = Σ HGETALL(trend:b:<id>)[q]   for id in [now-59 .. now]
```

**Score formula:**

```
score = base_count + recent_count × boost
                                    ↑ default 10
```

**Natural decay:** when a trend cools, no new `HINCRBY` hits its key. Once the bucket TTL expires, that period contributes zero to `recent_count` automatically. No background job needed.

**Demonstrated rank flip:**

| Query | base_count | recent_count | score | Base rank | Trending rank |
|---|---|---|---|---|---|
| `gmail` | 262 | 20 | 262 + 200 = **462** | **#1** | #2 |
| `gmail.com` | 250 | 40 | 250 + 400 = **650** | #2 | **#1** |

`gmail.com` overtakes `gmail` in trending mode purely because of recent activity, despite a lower all-time count.

---

## 4. Dataset

### Source

**AOL Query Log (Censored)** - a corpus of real search queries extracted from AOL search logs, with personally identifying information removed.

| Property | Value |
|---|---|
| File | `data/aol_freq_censored.json` |
| Format | `[{ "query": string, "count": number }, ...]` |
| Size | 94,240 unique queries, ~6.4 MB |
| Counts | Real frequency values (how many times each query appeared in the log) |

Sample:

```json
[
  { "query": "-",          "count": 98554 },
  { "query": "google",     "count": 12043 },
  { "query": "myspace",    "count": 9345  },
  { "query": "gmail",      "count": 262   },
  { "query": "ball gowns", "count": 38    }
]
```

### Loading

**Automatic (Docker):** on first boot, `main.js` calls `ensureLoaded()`. If the `queries` table is empty, the dataset is inserted in 1,000-row batches. Subsequent restarts skip the load (fast startup).

**Manual:**

```bash
# load (skips if data already present)
node data/load-dataset.js

# force reload (re-inserts, overwrites counts)
node data/load-dataset.js --force
```

**Inside a running container:**

```bash
docker exec <app-container> node data/load-dataset.js --force
```

**Schema** (`data/init.sql`, also mounted as Postgres init script):

```sql
CREATE TABLE IF NOT EXISTS queries (
  query      TEXT PRIMARY KEY,
  count      BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_queries_count ON queries (count DESC);
```

---

## 5. API Documentation

Base URL: `http://localhost:3000`

---

### `GET /suggest`

Returns up to 10 prefix-matched suggestions, sorted by score.

**Query parameters:**

| Parameter | Type | Required | Description |
|---|---|---|---|
| `q` | string | Yes | Prefix to search. Trailing spaces are preserved (e.g. `ball ` returns multi-word completions only). |
| `mode` | `base` \| `trending` | No | Ranking mode. Default: `base`. |

**Response:**

```json
{
  "prefix": "ball ",
  "mode": "base",
  "source": "cache",
  "suggestions": [
    { "query": "ball gowns",   "count": 38 },
    { "query": "ball busting", "count": 29 }
  ]
}
```

| Field | Description |
|---|---|
| `source` | `"cache"` (Redis hit) · `"index"` (computed from Trie) · `"empty"` (no prefix) |
| `suggestions[].count` | All-time search count (always present) |
| `suggestions[].recentCount` | Recent-window count (only present in `mode=trending`) |
| `suggestions[].score` | Computed score (only present in `mode=trending`) |

**Status codes:** `200 OK` always (empty prefix returns `suggestions: []`).

---

### `POST /search`

Records a search submission. Returns immediately; the write is batched.

**Request body (JSON):**

```json
{ "query": "ball gowns" }
```

**Response:**

```json
{ "message": "Searched", "query": "ball gowns" }
```

**Status codes:** `200 OK` on success · `400 Bad Request` if `query` is missing or empty.

---

### `GET /trending`

Returns the top trending queries ranked by recency-aware score.

**Response:**

```json
{
  "source": "computed",
  "trending": [
    {
      "query":       "gmail.com",
      "count":       250,
      "recentCount": 40,
      "score":       650
    }
  ]
}
```

| Field | Description |
|---|---|
| `source` | `"cache"` or `"computed"` |
| `trending[].score` | `base_count + recentCount × 10` |

---

### `GET /cache/debug`

Inspects the hash-ring routing for a given prefix key and reports cache status.

**Query parameters:**

| Parameter | Type | Required | Description |
|---|---|---|---|
| `prefix` | string | Yes | Prefix to inspect |
| `mode` | `base` \| `trending` | No | Default: `base` |

**Response:**

```json
{
  "key":          "suggest:base:ball",
  "keyHash":      2847392810,
  "virtualNode":  73,
  "physicalNode": "redis-2:6379",
  "cacheStatus":  "HIT",
  "ttlRemaining": 47
}
```

| Field | Description |
|---|---|
| `keyHash` | MD5 of the key as uint32 - the key's position on the 32-bit ring |
| `virtualNode` | Which of the 150 virtual positions for this physical node owns the key |
| `physicalNode` | The Redis instance that owns this key |
| `cacheStatus` | `"HIT"` (key exists) or `"MISS"` (key absent) |
| `ttlRemaining` | Seconds until expiry, or `null` if no TTL set |

---

### `GET /metrics`

Returns live counters for cache effectiveness, write reduction, and suggest latency.

**Response:**

```json
{
  "cache": {
    "hits":    312,
    "misses":  84,
    "hitRate": 0.788
  },
  "batchWrites": {
    "submissions":         138,
    "dbWriteRows":         5,
    "dbWriteOps":          1,
    "writeReductionRatio": 27.6
  },
  "suggestLatencyMs": {
    "p50":     0.55,
    "p95":     2.31,
    "samples": 396
  },
  "startupDbReads": 94240
}
```

| Field | Description |
|---|---|
| `cache.hitRate` | Fraction of `/suggest` calls served from Redis |
| `batchWrites.writeReductionRatio` | `submissions / dbWriteRows` - how many searches collapsed into each DB row |
| `suggestLatencyMs.p50/p95` | Measured inside the route handler (excludes network); p50 = typical, p95 = tail |
| `startupDbReads` | Rows read from Postgres to build the Trie at startup |

---

## 6. Design Choices and Trade-offs

### 6.1 Why Node.js + Fastify?

Typeahead has a fan-out read pattern: one request → check cache → possibly check Trie → fill cache. These are I/O operations, not CPU work. Node.js's non-blocking event loop handles high-concurrency I/O efficiently without threading overhead. Fastify adds low-overhead JSON serialization and a plugin system without the bloat of Express.

**Alternative considered:** Python + FastAPI. Async Python is capable, but the ecosystem for high-frequency low-latency I/O is less mature, and the ioredis client has no equivalent. Node.js was the clear fit.

---

### 6.2 Why PostgreSQL over SQLite?

SQLite uses file-level locking. The batch writer holds a write transaction while flushing; concurrent reads during that window would serialize. PostgreSQL uses MVCC - readers never block writers. It also supports `ON CONFLICT DO UPDATE` with `RETURNING` in a single statement, which the batch writer relies on for atomic upsert + new-total retrieval.

---

### 6.3 Why an in-memory Trie instead of querying Postgres?

A query like `SELECT query, count FROM queries WHERE query LIKE 'ball%' ORDER BY count DESC LIMIT 10` hits an index but still does a range scan and sort on every keystroke. At 300ms debounce with many concurrent users, this creates a read thundering herd on Postgres.

The Trie trades memory (~150 MB) for O(|prefix|) lookups with no I/O. After the one-time startup load, Postgres is never read again on the suggest path. The cache further reduces Trie lookups to zero for repeated prefixes.

**Trade-off:** the Trie is not durable. A crash loses the in-memory state. Mitigation: it rebuilds from Postgres in seconds at startup. Losing suggestions for a few seconds during a restart is acceptable.

---

### 6.4 Why consistent hashing over modulo hashing?

With `hash(key) % N`, adding or removing one Redis node invalidates (reassigns) approximately `(N-1)/N` of all keys - effectively a full cache flush. For N=3 that's 67% of keys. Consistent hashing limits reassignment to ~1/N ≈ 33% of keys, scoped to segments adjacent to the changed node.

150 virtual nodes per physical node ensures even distribution despite having only 3 nodes. With 10 virtual nodes the per-node variance can exceed ±15%.

---

### 6.5 Why cache the computed top-10 list rather than raw counts?

The expensive operation is not reading counts - it's finding and ranking the top 10 completions for a prefix. For base mode this is O(1) from the Trie (no cost). For trending mode it involves fetching 60 Redis hash buckets and merging. Caching the finished suggestion list means a cache hit skips all of that.

**TTL differentiation:** base suggestions (60s) change slowly - popularity is stable. Trending suggestions (10s) can change minute by minute. Shorter TTL accepts slightly more Redis reads in exchange for fresher recency ranking.

---

### 6.6 Why time-bucketed Redis hashes over sorted sets?

Redis sorted sets (`ZADD`, `ZINCRBY`) would require a periodic cleanup job to remove entries older than the window - a background task that adds operational complexity. Time-bucketed hashes set a TTL per bucket; Redis cleans them automatically. The window slides forward by simply considering the current 60 live bucket keys. No cron job, no cleanup, no separate expiry tracking.

**Trade-off:** `HGETALL` over 60 bucket keys is more I/O than a single sorted set query. Mitigated by:
1. All 60 fetches run in parallel via `Promise.all`.
2. Trending results are cached at 10s TTL - most `/trending` calls never reach the bucket reads.

---

### 6.7 Batch write durability trade-off

Queries buffered in memory at the moment of an unclean process kill are lost. The system does not use a write-ahead log or a durable queue.

**Accepted because:**
- The data is search counts, not financial transactions. Losing a few counts is cosmetically undesirable, not catastrophic.
- The flush interval is 5 seconds, so the maximum loss window is small.
- `SIGTERM`/`SIGINT` handlers flush the buffer before exit, covering clean shutdowns (container restarts, rolling deploys).
- A durable alternative (Redis Streams, Kafka, Postgres WAL) would add significant operational complexity disproportionate to this workload.

---

### 6.8 Trailing space in prefix queries

Trimming trailing whitespace from the user's prefix loses information. `"ball "` and `"ball"` have different suggestion sets: the former should match only multi-word queries (`"ball gowns"`, `"ball park"`), not single-word ones (`"balloons"`). The backend uses `.trimStart()` (strips only leading whitespace) to preserve intentional trailing spaces.

---

## 7. Performance Report

All measurements taken against a `docker compose up --build` stack on a local machine (AMD Ryzen 7, 32 GB RAM, Docker Desktop). Numbers are representative; absolute values vary by hardware.

### 7.1 Suggest latency

| Metric | Cold (first request) | Warm (cache populated) |
|---|---|---|
| p50 | 3-5 ms | **0.5 ms** |
| p95 | 8-12 ms | **2.3 ms** |

Cold p50 reflects a Trie lookup + Redis SET. Warm p50 reflects a single Redis GET + JSON parse. The Trie walk itself is under 0.1 ms for all measured prefixes.

**Latency breakdown (warm, cache miss):**

| Step | Time |
|---|---|
| Hash ring routing | < 0.1 ms |
| Redis GET (miss) | 0.3-0.8 ms |
| Trie getTopK | < 0.1 ms |
| Redis SET (cache fill) | 0.3-0.8 ms |
| JSON serialisation | < 0.1 ms |
| **Total** | **~1-2 ms** |

### 7.2 Cache hit rate

| Phase | Hit rate |
|---|---|
| Cold start (first requests) | 0% |
| After 2-5 minutes normal use | 60-75% |
| Sustained use (same prefix set) | **78-88%** |

Hit rate converges quickly because typeahead prefixes follow a power-law distribution: a small number of short prefixes (`"g"`, `"go"`, `"goo"`) account for a large fraction of requests. Once cached they stay cached for 60s.

### 7.3 Batch write reduction

Observed in a 30-second test: 138 search submissions → 5 distinct queries → 1 database transaction.

| Metric | Value |
|---|---|
| Total submissions | 138 |
| Distinct DB rows written | 5 |
| DB transactions | 1 |
| Write reduction ratio | **27.6×** |

The ratio grows with traffic - a higher submission rate means more repeated queries collapsing in the buffer before each flush. At low traffic (many unique queries per flush) the ratio approaches 1.

### 7.4 Startup time

| Step | Time |
|---|---|
| Dataset already loaded (skip) | < 0.1s |
| Dataset load (94,240 rows, cold) | ~8-12s |
| Trie build from Postgres | ~3-4s |
| Total to first request (hot restart) | ~4s |
| Total to first request (cold boot) | ~14s |

### 7.5 Cache distribution (consistent hashing)

Key distribution across nodes measured over 30,000 cache keys:

| Node | Key count | Share |
|---|---|---|
| redis-0 | ~10,020 | 33.4% |
| redis-1 | ~9,870 | 32.9% |
| redis-2 | ~10,110 | 33.7% |

Distribution variance ≈ ±1% with 150 virtual nodes per node.

### 7.6 Resource usage (steady state)

| Resource | Value |
|---|---|
| App container memory | ~220 MB (Trie + Node.js runtime) |
| Postgres disk (94k rows) | ~12 MB |
| Redis memory (per node, warm) | ~4-8 MB |
| Postgres connections | 10 (pool size) |
| CPU (idle, no requests) | < 1% |

---

*Report generated from source inspection and live measurements against the Docker stack.*

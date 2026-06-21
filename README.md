# Search Typeahead System

A production-realistic search autocomplete system. Suggests popular queries as you type, ranks by overall popularity **and** recent activity, routes cache lookups via **consistent hashing** across 3 Redis nodes, and **batches** writes to minimize DB pressure.

---

## Quick Start

```bash
docker compose up --build
```

Open **[http://localhost:3000](http://localhost:3000)**

First boot auto-loads 94,240 real AOL queries into Postgres, builds the in-memory Trie, then starts serving. Data persists in named Docker volumes - restarts skip the load step.

```bash
docker compose down -v   # wipe all persisted data
```

---

## System Architecture

```mermaid
graph TD
    Browser["Browser\n(Vanilla JS)"]

    subgraph Docker Compose
        App["Fastify App :3000"]
        Trie["In-Memory Trie\n(pre-sorted top-K per node)"]
        Buffer["Batch Buffer\nMap&lt;query, delta&gt;"]
        PG["PostgreSQL 16\n(source of truth)"]
        R0["redis-0 :6379"]
        R1["redis-1 :6380"]
        R2["redis-2 :6381"]
        Ring["Consistent Hash Ring\n(MD5, 150 vnodes each)"]
    end

    Browser -->|"GET /suggest\nGET /trending\nPOST /search"| App
    App -->|"prefix lookup O(1)"| Trie
    App -->|"key → node"| Ring
    Ring -->|"owns ~33% of keys"| R0
    Ring -->|"owns ~33% of keys"| R1
    Ring -->|"owns ~33% of keys"| R2
    App -->|"add(query)"| Buffer
    Buffer -->|"flush every 5s or 100 items\none transaction"| PG
    PG -->|"startup: SELECT all rows"| Trie
```

### Why these components?

| Decision | Alternative considered | Reason chosen |
|---|---|---|
| PostgreSQL as primary store | SQLite | ACID transactions, concurrent writes from batch flusher, production-standard |
| 3× Redis for cache | Single Redis | Demonstrates distributed caching; consistent hashing shows key distribution |
| In-memory Trie | Query Postgres on every keystroke | O(1) prefix lookup with zero DB reads on the hot path |
| Consistent hashing | Modulo hashing (`key % N`) | Remaps only ~1/N keys when a node is added/removed vs. remapping all keys |
| Time-bucketed Redis hashes for trending | Redis Sorted Sets | Buckets expire naturally; no manual cleanup; window slides without a background job |
| Batch buffer (in-process Map) | Message queue (Kafka, SQS) | Sufficient for this workload; avoids infra complexity; flush on SIGTERM covers the durability gap |

---

## Request Flows

### Suggest - `GET /suggest?q=<prefix>&mode=base|trending`

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as Fastify
    participant Ring as Hash Ring
    participant R as Redis node
    participant T as Trie

    B->>A: GET /suggest?q=ball &mode=base
    A->>Ring: locate("suggest:base:ball ")
    Ring-->>A: redis-2 (clockwise from key hash)
    A->>R: GET suggest:base:ball 
    alt cache HIT (TTL remaining)
        R-->>A: cached JSON
        A-->>B: { suggestions, source: "cache" }
    else cache MISS
        A->>T: getTopK("ball ")
        T-->>A: ["ball gowns", "ball park", ...]
        A->>R: SET suggest:base:ball  EX 60
        A-->>B: { suggestions, source: "index" }
    end
```

**Latency profile:** cache HIT ≈ 0.5-1 ms (Redis RTT). Cache MISS ≈ 2-4 ms (Trie walk + Redis write). Postgres is never read after startup.

### Search submission - `POST /search { query }`

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as Fastify
    participant Buf as Batch Buffer
    participant PG as PostgreSQL
    participant T as Trie
    participant R as Redis

    B->>A: POST /search { query: "ball gowns" }
    A->>Buf: buffer.set("ball gowns", delta + 1)
    A-->>B: 200 { message: "Searched" }   ← immediate return

    note over Buf: flush trigger: 5 s timer OR 100 distinct queries

    Buf->>PG: INSERT ... ON CONFLICT DO UPDATE count = count + delta
    note over PG: one transaction, N rows - atomic, idempotent
    PG-->>Buf: [{query, new_count}, ...]
    Buf->>T: trie.upsert(query, new_count)
    Buf->>R: HINCRBY trend:b:<minute> "ball gowns" delta
    Buf->>R: DEL suggest:base:ball  suggest:trending:ball  ...
```

**Why return immediately?** Write latency must not block the user. The buffer absorbs bursts; the DB sees a fraction of the raw request rate.

### Trending score - `GET /trending` or `mode=trending`

```mermaid
flowchart LR
    B59["bucket\nt-59 min"] & Bx["..."] & B1["bucket\nt-1 min"] & B0["bucket\nt (now)"]
    -->|"HGETALL × 60 buckets\n(parallel)"| Sum["sum per-query\nrecent counts"]
    -->|"score =\nbase_count + recent × 10"| Rank["sort desc\nslice top-N"]
    -->|"SET trending:top EX 10"| Cache["Redis cache\nTTL 10s"]
    --> Out["response"]
```

---

## Component Deep Dives

### Consistent Hashing (`hash-ring.js`, `cache.js`)

The 3 Redis nodes are placed on a **32-bit integer ring** at `150 virtual positions` each (450 points total). Each virtual node position is computed as `MD5("redis-0:6379#0")` → first 4 bytes as uint32.

To route a cache key:
1. Hash the key: `MD5("suggest:base:go")` → uint32
2. Binary-search the sorted ring for the **first point ≥ key hash**
3. Wrap around to index 0 if past the max point
4. Return the physical node that owns that virtual position

```
Ring (simplified, 3 nodes × 4 vnodes for illustration):

0 ──── r0:v0 ── r2:v0 ── r1:v0 ── r0:v1 ── r1:v1 ── r2:v1 ── 2³²-1
          ▲                                                 ▲
          │                                                 │
    key hashes here                                wrap to r0:v0
```

**Why 150 vnodes?** With 3 nodes × 150 = 450 ring points, empirically verified load distribution is ~33% ± 3% per node across 30k keys. With fewer vnodes (e.g. 10), variance is high - one node could own 50%+ of keys.

**Adding/removing a node:** only the keys that were owned by ring segments adjacent to the new/removed node move. ~1/N of keys are affected vs. full remap with modulo hashing.

Inspect routing live: `GET /cache/debug?prefix=go&mode=base`

---

### In-Memory Trie (`trie.js`)

Every `TrieNode` stores:
- `children: Map<char, TrieNode>`
- `topK: [{ query, count }]` - pre-sorted, capped at K=10

On `upsert(query, count)`:
1. Walk from root, creating nodes as needed
2. At **every ancestor node** (including root), call `_offer(node, query, count)`:
   - Remove stale entry for this query (if any)
   - Insert in sorted position
   - Trim list to K

On `getTopK(prefix)`:
1. Walk to the node for the last character of the prefix
2. Return a copy of `node.topK` - **no subtree scan needed**

**Lookup is O(|prefix|)**, effectively O(1) for short prefixes. Lists are always correct because counts only grow - no re-sorting of unrelated entries needed on update.

**Memory:** 94,240 queries → Trie with ~400k nodes (character-level sharing). Each node stores up to 10 query strings. Heap usage ≈ 150-200 MB, well within the `--max-old-space-size=2048` Docker limit.

---

### Batch Writer (`batch-writer.js`)

```
             /search calls
                  │
                  ▼
         Map<query, delta>   ← in-process, no I/O
                  │
         flush (5s OR 100 items)
                  │
     ┌────────────┴────────────────┐
     │  DB step (isolated)         │  ← requeue on failure
     │  INSERT ... ON CONFLICT      │
     │  DO UPDATE count + delta     │
     └────────────┬────────────────┘
                  │ success
     ┌────────────┴────────────────┐
     │  Post-DB (best-effort)       │  ← log & continue on failure
     │  trie.upsert()               │
     │  trending.record()           │
     │  cache.del(affected keys)    │
     └─────────────────────────────┘
```

**Isolation is critical.** The DB upsert is `count + delta` (additive). If the DB commits but Redis then fails and we requeue the delta, the next flush would double-count. The solution: only requeue deltas on DB failure. Post-DB steps are best-effort - Trie rebuilds on restart, stale cache entries expire on TTL.

**Write reduction** observed in testing: 138 submissions → 5 DB rows written → **27.6× reduction ratio** (repeated queries collapsed in the buffer before write).

**Durability trade-off:** queries buffered at crash time are lost. Mitigated by:
- Short flush interval (5s)
- SIGTERM/SIGINT handler calls `batchWriter.stop()` → flushes before exit
- Losing a few counts is acceptable; the system is eventually consistent, not strictly durable

---

### Trending / Recency (`trending.js`)

**Tracking recent activity:** every call to `trending.record(deltas)` does `HINCRBY trend:b:<bucket_id> <query> <delta>` where `bucket_id = floor(epoch_seconds / 60)`. Each bucket is a Redis Hash, one per minute.

**Window:** the last 60 buckets = last 60 minutes are "live". `_recentCounts()` runs `HGETALL` in parallel across all 60 bucket keys and sums per-query counts.

**Score formula:**
```
score = base_count + recent_count × boost
      = base_count + recent_count × 10
```

**Natural decay:** each bucket has TTL = `windowSeconds + bucketSeconds` (≈ 61 min). When a trend dies down, its bucket values stop being incremented. After the window, old buckets expire automatically - no cron job, no manual cleanup needed.

**Demonstrated rank flip:** query `gmail.com` (base count 250) → after 40 recent searches → score 650. Query `gmail` (base count 262) → score 462 with fewer recent hits. In `mode=trending`, `gmail.com` ranks #1; in `mode=base`, `gmail` ranks #1.

---

## Observability - `GET /metrics`

```json
{
  "cache": {
    "hits": 312,
    "misses": 84,
    "hitRate": 0.788
  },
  "batchWrites": {
    "submissions": 138,
    "dbWriteRows": 5,
    "dbWriteOps": 1,
    "writeReductionRatio": 27.6
  },
  "suggestLatencyMs": {
    "p50": 0.55,
    "p95": 2.31,
    "samples": 396
  },
  "startupDbReads": 94240
}
```

**Latency** is measured end-to-end inside the route handler (excludes network). p50 ≈ 0.5 ms (cache hit). p95 ≈ 2-3 ms (cache miss → Trie walk).

**Cache hit rate** grows with repeated prefixes. Cold start: 0%. After a few minutes of normal use: 70-85%.

**Write reduction ratio** = `submissions / dbWriteRows`. Value > 1 means batching is working. Ratio grows as the same queries repeat within a flush window.

---

## API Reference

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/suggest?q=<prefix>&mode=base\|trending` | Up to 10 prefix-matched suggestions, sorted by score |
| `POST` | `/search` body: `{ "query": "..." }` | Records query in batch buffer; returns `{ "message": "Searched" }` |
| `GET` | `/trending` | Top N trending queries (recency-weighted scores) |
| `GET` | `/cache/debug?prefix=<prefix>&mode=base\|trending` | Hash ring routing + HIT/MISS/TTL for the prefix key |
| `GET` | `/metrics` | Cache hit rate, write reduction, p50/p95 suggest latency |

---

## Configuration (`config.env`)

All tunables are env vars. See [`config.env`](config.env) for the full Docker stack config; set in a `.env` file in `backend/` for local dev.

| Variable | Default | What it controls |
|---|---|---|
| `SUGGEST_LIMIT` | 10 | Max suggestions returned |
| `CACHE_TTL` | 60 | Base-mode suggestion cache TTL (seconds) |
| `FLUSH_INTERVAL_MS` | 5000 | Max time between batch flushes |
| `FLUSH_THRESHOLD` | 100 | Flush early when this many distinct queries buffer up |
| `TRENDING_WINDOW` | 3600 | Recency look-back window (seconds) |
| `TRENDING_BUCKET` | 60 | One Redis bucket per this many seconds |
| `TRENDING_BOOST` | 10 | Multiplier applied to recent hit count in score |
| `TRENDING_TTL` | 10 | Cache TTL for trending results (shorter = fresher) |
| `VIRTUAL_NODES` | 150 | Virtual nodes per Redis instance on the hash ring |

---

## Dataset

**AOL query log** (censored) - 94,240 real search queries with frequency counts.  
Format: `[{ "query": string, "count": number }]`. File: `data/aol_freq_censored.json`. Already in the repo - no download needed.

Loaded by `data/load-dataset.js` on first boot (skipped on restart if table has data). Force reload: `docker exec <app> node data/load-dataset.js --force`.

---

## Project Layout

```
backend/
  src/
    config.js          env vars → typed config object
    db.js              Postgres pool, loadAllQueries(), applyBatch()
    trie.js            TrieNode + Trie with pre-computed top-K lists
    hash-ring.js       Ketama-style consistent hash ring (MD5, uint32)
    cache.js           DistributedCache - routes get/set/del via hash ring
    trending.js        Time-bucketed recency tracking + scoring
    batch-writer.js    In-memory buffer, flush logic, graceful shutdown
    metrics.js         In-memory counters + percentile latency tracker
    routes/
      suggest.js       GET /suggest
      search.js        POST /search
      trending.js      GET /trending
      cache-debug.js   GET /cache/debug
      metrics.js       GET /metrics
    main.js            Startup sequence + graceful shutdown

frontend/
  index.html           Markup + mode toggle + accessibility roles
  app.js               Debounced fetch, keyboard nav, trending poll
  style.css            Dark theme, dropdown, responsive layout

data/
  init.sql             Schema DDL (single source of truth)
  load-dataset.js      Batch inserts aol_freq_censored.json → Postgres
  aol_freq_censored.json

config.env             All Docker env vars (committed, no secrets)
docker-compose.yml     postgres + redis-0/1/2 + app; named volumes
backend/Dockerfile     node:20-alpine, npm ci, COPY data + frontend
```

## Credits
- Censored AOL Query Dataset: [PushkarDesai-06](https://github.com/PushkarDesai-06)

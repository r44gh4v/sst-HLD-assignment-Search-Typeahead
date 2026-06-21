// Recency-aware ranking using time-bucketed counters in Redis.
//
// The look-back window is split into fixed-size buckets (default: 60 buckets
// of 60s = 1 hour). Each search increments a per-query field in the CURRENT
// bucket, and every bucket is given a TTL so it disappears once it leaves the
// window. That single design choice gives us:
//
//   * recent_count(query) = sum of the query's field across live buckets
//   * automatic decay      = old buckets EXPIRE, so a query that was hot an
//                            hour ago contributes 0 recent hits now. This is
//                            how we avoid permanently over-ranking a query
//                            that spiked only briefly.
//
// Final score blends history and recency:
//     score = base_count + (recent_count * boost)
import { config } from './config.js';

export class Trending {
    constructor(cache, trie) {
        this.cache = cache;
        this.trie = trie;
        this.t = config.trending;
        this.bucketCount = Math.ceil(this.t.windowSeconds / this.t.bucketSeconds);
    }

    _bucketKey(epochSec) {
        return `trend:b:${Math.floor(epochSec / this.t.bucketSeconds)}`;
    }

    // Keys for every bucket currently inside the window.
    _liveBucketKeys(nowSec) {
        const current = Math.floor(nowSec / this.t.bucketSeconds);
        const keys = [];
        for (let i = 0; i < this.bucketCount; i++) keys.push(`trend:b:${current - i}`);
        return keys;
    }

    // Record a batch of recent searches (called from the batch writer's flush).
    async record(deltas, nowSec = Math.floor(Date.now() / 1000)) {
        if (deltas.size === 0) return;
        const key = this._bucketKey(nowSec);
        const pipe = this.cache.client(key).pipeline();
        for (const [query, delta] of deltas) pipe.hincrby(key, query, delta);
        // Keep the bucket slightly past the window, then let Redis expire it.
        pipe.expire(key, this.t.windowSeconds + this.t.bucketSeconds);
        await pipe.exec();
    }

    // Sum recent hits per query across all live buckets. Returns Map<query,n>.
    async _recentCounts(nowSec) {
        const keys = this._liveBucketKeys(nowSec);
        // Each bucket key may live on a different node; fetch them in parallel.
        const hashes = await Promise.all(keys.map((k) => this.cache.client(k).hgetall(k)));
        const totals = new Map();
        for (const hash of hashes) {
            for (const [query, c] of Object.entries(hash)) {
                totals.set(query, (totals.get(query) || 0) + Number(c));
            }
        }
        return totals;
    }

    // Top-N trending queries overall: base popularity + recency boost.
    async top(nowSec = Math.floor(Date.now() / 1000)) {
        const recent = await this._recentCounts(nowSec);
        const scored = [];
        for (const [query, recentCount] of recent) {
            const baseCount = this.trie.getCount(query);
            scored.push({
                query,
                count: baseCount,
                recentCount,
                score: baseCount + recentCount * this.t.boost,
            });
        }
        scored.sort((a, b) => b.score - a.score);
        return scored.slice(0, this.t.limit);
    }

    // Recency-aware suggestions for a prefix.
    //
    // Candidates = the prefix's base top-K from the Trie PLUS any recently
    // active query that also matches the prefix. The second part is what lets a
    // freshly trending query break into the suggestion list even if its all-time
    // count is low.
    async suggest(prefix, nowSec = Math.floor(Date.now() / 1000)) {
        const p = prefix.toLowerCase();
        const recent = await this._recentCounts(nowSec);

        const candidates = new Map(); // query -> baseCount
        for (const e of this.trie.getTopK(p)) candidates.set(e.query, e.count);
        for (const query of recent.keys()) {
            if (query.startsWith(p) && !candidates.has(query)) {
                candidates.set(query, this.trie.getCount(query));
            }
        }

        const scored = [...candidates.entries()].map(([query, count]) => {
            const recentCount = recent.get(query) || 0;
            return { query, count, recentCount, score: count + recentCount * this.t.boost };
        });
        scored.sort((a, b) => b.score - a.score);
        return scored.slice(0, config.suggestLimit);
    }
}

// Batch writer.
//
// Collects search submissions in an in-memory buffer and writes them to
// Postgres in batches, turning many tiny writes into a few big ones. Repeated
// queries are aggregated in the buffer before they are ever written.
//
// Flush happens when EITHER:
//   * the timer fires (every flushIntervalMs), OR
//   * the buffer reaches flushThreshold distinct queries.
//
// Failure trade-off: anything still in the buffer when the process is killed
// WITHOUT a clean shutdown is lost. We mitigate with a short flush interval
// and a SIGTERM/SIGINT handler (see main.js) that flushes before exit. The
// alternative - a durable write-ahead log - adds complexity we don't need for
// this workload, where losing a few un-flushed counts is acceptable.
import { config } from './config.js';

export class BatchWriter {
    constructor({ db, trie, cache, trending, metrics }) {
        this.db = db;
        this.trie = trie;
        this.cache = cache;
        this.trending = trending;
        this.metrics = metrics;

        this.buffer = new Map(); // query -> accumulated delta (this is the aggregation)
        this.timer = null;
        this.flushing = false;
    }

    start() {
        this.timer = setInterval(
            () => this.flush().catch((e) => console.error('[batch] flush error', e)),
            config.flushIntervalMs,
        );
    }

    // Record one search submission. Repeated queries accumulate in the buffer.
    add(query) {
        const q = query.toLowerCase();
        this.buffer.set(q, (this.buffer.get(q) || 0) + 1);
        this.metrics.submissions++;
        if (this.buffer.size >= config.flushThreshold) {
            this.flush().catch((e) => console.error('[batch] flush error', e));
        }
    }

    async flush() {
        if (this.flushing || this.buffer.size === 0) return;
        this.flushing = true;

        // Snapshot + reset the buffer so new submissions accumulate cleanly while
        // we write.
        const deltas = this.buffer;
        this.buffer = new Map();

        // STEP 1 - the ONLY step we requeue on. The Postgres upsert is additive
        // (count = count + delta), so it must never be applied twice. If it fails,
        // put the deltas back for the next flush and bail before anything else runs.
        let rows;
        try {
            rows = await this.db.applyBatch(deltas);
        } catch (e) {
            for (const [q, d] of deltas) this.buffer.set(q, (this.buffer.get(q) || 0) + d);
            this.flushing = false;
            throw e;
        }

        this.metrics.dbWriteRows += rows.length;
        this.metrics.dbWriteOps += 1;

        // STEPS 2-4 run AFTER Postgres has committed. Their failures must NOT
        // requeue the deltas - that would double-count on the next flush. They
        // update DERIVED state (in-memory Trie + cache), which self-heals: the
        // Trie is rebuilt on restart and stale cache entries expire on their TTL.
        // So these are best-effort: on error we log and move on, counts stay safe.
        try {
            // 2. Refresh the in-memory Trie with the new totals.
            for (const { query, count } of rows) this.trie.upsert(query, Number(count));

            // 3. Record recency data for trending.
            await this.trending.record(deltas);

            // 4. Invalidate cached suggestions for every affected prefix, in both
            //    ranking modes, plus the global trending result.
            const keys = new Set(['trending:top']);
            for (const query of deltas.keys()) {
                for (let i = 1; i <= query.length; i++) {
                    const prefix = query.slice(0, i);
                    keys.add(`suggest:base:${prefix}`);
                    keys.add(`suggest:trending:${prefix}`);
                }
            }
            await this.cache.del([...keys]);
        } catch (e) {
            console.error('[batch] post-write (trending/cache) step failed; DB counts are safe', e);
        } finally {
            this.flushing = false;
        }
    }

    // Called on shutdown: stop the timer and flush whatever is buffered.
    async stop() {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        await this.flush();
    }
}

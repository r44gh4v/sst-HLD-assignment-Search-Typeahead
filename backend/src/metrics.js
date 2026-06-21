// In-memory counters + latency samples backing the /metrics endpoint.
//
// Tracks cache effectiveness, write reduction from batching, and suggest
// latency percentiles. Note: the suggest request path never touches
// Postgres (the Trie serves it), so request-time DB reads are zero by
// design - `dbReads` only counts the one-time startup load.
export class Metrics {
    constructor() {
        this.cacheHits = 0;
        this.cacheMisses = 0;
        this.dbReads = 0;       // rows read at startup to build the Trie
        this.dbWriteRows = 0;   // rows upserted by the batch writer
        this.dbWriteOps = 0;    // flush transactions (each is one DB round trip)
        this.submissions = 0;   // total POST /search calls
        this.suggestSamples = [];
        this.maxSamples = 1000;
    }

    recordSuggestLatency(ms) {
        this.suggestSamples.push(ms);
        if (this.suggestSamples.length > this.maxSamples) this.suggestSamples.shift();
    }

    percentile(p) {
        if (this.suggestSamples.length === 0) return 0;
        const sorted = [...this.suggestSamples].sort((a, b) => a - b);
        // Nearest-rank: the p-th percentile is the ceil(p/100 * n)-th value (1-based).
        const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
        return Number(sorted[idx].toFixed(3));
    }

    snapshot() {
        const totalReads = this.cacheHits + this.cacheMisses;
        return {
            cache: {
                hits: this.cacheHits,
                misses: this.cacheMisses,
                hitRate: totalReads ? Number((this.cacheHits / totalReads).toFixed(3)) : 0,
            },
            batchWrites: {
                submissions: this.submissions,        // N searches submitted
                dbWriteRows: this.dbWriteRows,         // rows actually written
                dbWriteOps: this.dbWriteOps,           // DB transactions (M << N)
                // How many submissions collapsed into a single written row on average.
                writeReductionRatio: this.dbWriteRows
                    ? Number((this.submissions / this.dbWriteRows).toFixed(2))
                    : 0,
            },
            suggestLatencyMs: {
                p50: this.percentile(50),
                p95: this.percentile(95),
                samples: this.suggestSamples.length,
            },
            startupDbReads: this.dbReads,
        };
    }
}

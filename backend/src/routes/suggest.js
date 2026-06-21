// GET /suggest?q=<prefix>&mode=base|trending
//
// The cache-first read path:
//   1. Try the distributed cache (routed by consistent hashing).
//   2. On a miss, compute from the in-memory Trie (+ recency if trending).
//   3. Fill the cache so the next identical prefix is a hit.
import { config } from '../config.js';

export default async function suggestRoute(fastify) {
    const { cache, trie, trending, metrics } = fastify.services;

    fastify.get('/suggest', async (request) => {
        const start = performance.now();

        const q = (request.query.q ?? '').toString().trimStart().toLowerCase();
        const mode = request.query.mode === 'trending' ? 'trending' : 'base';

        // Empty / missing input -> empty list (graceful, not an error).
        if (!q) {
            metrics.recordSuggestLatency(performance.now() - start);
            return { prefix: q, mode, source: 'empty', suggestions: [] };
        }

        const cacheKey = `suggest:${mode}:${q}`;

        // 1. Cache first.
        const cached = await cache.get(cacheKey);
        if (cached !== null) {
            metrics.cacheHits++;
            metrics.recordSuggestLatency(performance.now() - start);
            return { prefix: q, mode, source: 'cache', suggestions: cached };
        }
        metrics.cacheMisses++;

        // 2. Compute from the Trie (+ recency for trending mode).
        const suggestions = mode === 'trending' ? await trending.suggest(q) : trie.getTopK(q);

        // 3. Fill the cache. Trending results get a short TTL because recency
        //    changes quickly; base results can live longer.
        const ttl = mode === 'trending' ? config.trending.ttlSeconds : config.cacheTtlSeconds;
        await cache.set(cacheKey, suggestions, ttl);

        metrics.recordSuggestLatency(performance.now() - start);
        return { prefix: q, mode, source: 'index', suggestions };
    });
}

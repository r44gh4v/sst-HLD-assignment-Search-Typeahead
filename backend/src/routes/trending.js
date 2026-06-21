// GET /trending  -> top trending queries (recency-weighted).
//
// Cached briefly so a burst of requests doesn't recompute the window every
// time; the short TTL keeps it fresh.
import { config } from '../config.js';

export default async function trendingRoute(fastify) {
    const { cache, trending } = fastify.services;

    fastify.get('/trending', async () => {
        const cacheKey = 'trending:top';

        const cached = await cache.get(cacheKey);
        if (cached !== null) return { source: 'cache', trending: cached };

        const top = await trending.top();
        await cache.set(cacheKey, top, config.trending.ttlSeconds);
        return { source: 'computed', trending: top };
    });
}

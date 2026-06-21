// GET /cache/debug?prefix=<prefix>&mode=base|trending
//
// Shows how a prefix key is routed by the consistent hash ring (which
// physical node + virtual node own it) and whether that node currently
// holds the key (HIT/MISS) with its remaining TTL.
export default async function cacheDebugRoute(fastify) {
    const { cache } = fastify.services;

    fastify.get('/cache/debug', async (request) => {
        const prefix = (request.query.prefix ?? '').toString().trim().toLowerCase();
        const mode = request.query.mode === 'trending' ? 'trending' : 'base';
        const key = `suggest:${mode}:${prefix}`;
        return cache.inspect(key);
    });
}

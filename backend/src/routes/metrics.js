// GET /metrics -> cache hit rate, batch write reduction, suggest latency.
export default async function metricsRoute(fastify) {
    const { metrics } = fastify.services;
    fastify.get('/metrics', async () => metrics.snapshot());
}

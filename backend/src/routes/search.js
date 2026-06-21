// POST /search  { "query": "..." }
//
// Returns the dummy response immediately and hands the query to the batch
// writer. The actual Postgres write happens later, in a batch.
export default async function searchRoute(fastify) {
    const { batchWriter } = fastify.services;

    fastify.post('/search', async (request, reply) => {
        const query = (request.body?.query ?? '').toString().trim();
        if (!query) {
            reply.code(400);
            return { error: 'query is required' };
        }

        batchWriter.add(query); // buffered; flushed in a batch later
        return { message: 'Searched', query };
    });
}

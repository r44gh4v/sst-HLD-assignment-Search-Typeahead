// Application entry point.
//
// Startup sequence:
//   1. Auto-load the dataset into Postgres if the table is empty.
//   2. Build the in-memory Trie from Postgres.
//   3. Wire up the distributed cache, trending, and batch writer.
//   4. Register the API routes and serve the static frontend.
//   5. Install a graceful-shutdown handler that flushes the batch buffer.
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyCors from '@fastify/cors';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { config } from './config.js';
import * as db from './db.js';
import { Trie } from './trie.js';
import { DistributedCache } from './cache.js';
import { Trending } from './trending.js';
import { BatchWriter } from './batch-writer.js';
import { Metrics } from './metrics.js';
import { ensureLoaded } from '../../data/load-dataset.js';

import suggestRoute from './routes/suggest.js';
import searchRoute from './routes/search.js';
import trendingRoute from './routes/trending.js';
import cacheDebugRoute from './routes/cache-debug.js';
import metricsRoute from './routes/metrics.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function main() {
    const fastify = Fastify({ logger: true });
    const metrics = new Metrics();

    // Allow requests from file:// origins (local HTML preview) and any
    // localhost port. The `null` origin is what browsers send for file://.
    await fastify.register(fastifyCors, {
        origin: (origin, cb) => {
            if (!origin || origin === 'null' || /^https?:\/\/localhost(:\d+)?$/.test(origin)) {
                cb(null, true);
            } else {
                cb(new Error('CORS: origin not allowed'), false);
            }
        },
    });

    // 1. Make sure the dataset is loaded (no-op if it already is).
    await ensureLoaded();

    // 2. Build the in-memory Trie from Postgres.
    const trie = new Trie();
    const rows = await db.loadAllQueries();
    for (const { query, count } of rows) trie.upsert(query, Number(count));
    metrics.dbReads = rows.length;
    fastify.log.info(`Trie built from ${trie.size} queries`);

    // 3. Cache, trending, batch writer.
    const cache = new DistributedCache();
    const trending = new Trending(cache, trie);
    const batchWriter = new BatchWriter({ db, trie, cache, trending, metrics });
    batchWriter.start();

    // Shared services, available to every route via fastify.services.
    fastify.decorate('services', { db, trie, cache, trending, batchWriter, metrics });

    // 4. API routes.
    await fastify.register(suggestRoute);
    await fastify.register(searchRoute);
    await fastify.register(trendingRoute);
    await fastify.register(cacheDebugRoute);
    await fastify.register(metricsRoute);

    // Static frontend (served at /).
    await fastify.register(fastifyStatic, {
        root: path.join(__dirname, '../../frontend'),
        prefix: '/',
    });

    // 5. Graceful shutdown: flush the buffer and close connections.
    let shuttingDown = false;
    const shutdown = async (signal) => {
        if (shuttingDown) return;
        shuttingDown = true;
        fastify.log.info(`${signal} received: flushing batch buffer and shutting down...`);
        try {
            await batchWriter.stop();
            await fastify.close();
            await cache.quit();
            await db.pool.end();
        } catch (e) {
            fastify.log.error(e);
        }
        process.exit(0);
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));

    await fastify.listen({ port: config.port, host: '0.0.0.0' });
}

main().catch((err) => {
    console.error('fatal startup error', err);
    process.exit(1);
});

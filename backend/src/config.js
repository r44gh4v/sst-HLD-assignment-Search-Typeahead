// Central configuration.
//
// Every tunable value lives here and is read from an environment variable
// with a sensible default, so the app runs with zero setup locally and is
// fully configurable inside Docker.
import 'dotenv/config';

function num(name, fallback) {
    const v = process.env[name];
    return v === undefined || v === '' ? fallback : Number(v);
}

export const config = {
    port: num('PORT', 3000),

    // PostgreSQL - the primary data store / source of truth.
    postgres: {
        host: process.env.PG_HOST || 'localhost',
        port: num('PG_PORT', 5432),
        user: process.env.PG_USER || 'postgres',
        password: process.env.PG_PASSWORD || 'postgres',
        database: process.env.PG_DATABASE || 'typeahead',
    },

    // Distributed cache nodes - comma separated "host:port" pairs.
    // Inside docker-compose these are service names (all on port 6379);
    // running locally they are localhost on three different ports.
    redisNodes: (process.env.REDIS_NODES || 'localhost:6379,localhost:6380,localhost:6381')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),

    // Consistent hashing - virtual nodes per physical node. More virtual
    // nodes => more even key distribution across the ring.
    virtualNodes: num('VIRTUAL_NODES', 150),

    // Suggestions.
    suggestLimit: num('SUGGEST_LIMIT', 10),
    cacheTtlSeconds: num('CACHE_TTL', 60),

    // Batch writer - flush when EITHER the timer fires OR the buffer fills.
    flushIntervalMs: num('FLUSH_INTERVAL_MS', 5000),
    flushThreshold: num('FLUSH_THRESHOLD', 100),

    // Trending (recency-aware ranking).
    trending: {
        windowSeconds: num('TRENDING_WINDOW', 3600), // total look-back window
        bucketSeconds: num('TRENDING_BUCKET', 60),   // size of each time bucket
        boost: num('TRENDING_BOOST', 10),            // weight applied to recent hits
        ttlSeconds: num('TRENDING_TTL', 10),         // cache TTL for trending results
        limit: num('TRENDING_LIMIT', 10),
    },
};

// PostgreSQL access layer.
//
// One shared connection pool for the whole app. Three operations matter:
//   - loadAllQueries(): read everything once at startup to build the Trie
//   - countQueries():   used to decide whether to auto-load the dataset
//   - applyBatch():     write a batch of count deltas in one transaction
import pg from 'pg';
import { config } from './config.js';

const { Pool } = pg;

export const pool = new Pool(config.postgres);

// Read every query + count. Used once at startup to build the in-memory Trie.
export async function loadAllQueries() {
    const res = await pool.query('SELECT query, count FROM queries');
    return res.rows; // [{ query, count }]
}

// Number of rows in the table - lets the app know if it must auto-load.
export async function countQueries() {
    const res = await pool.query('SELECT COUNT(*)::int AS n FROM queries');
    return res.rows[0].n;
}

// Apply a batch of count deltas in ONE transaction.
//
// deltas: Map<query, delta>. Builds a single multi-row upsert:
//   INSERT INTO queries (query, count, updated_at)
//   VALUES ($1,$2,now()), ($3,$4,now()), ...
//   ON CONFLICT (query) DO UPDATE SET count = queries.count + EXCLUDED.count
//
// Returns the affected rows with their NEW totals so the caller can refresh
// the Trie without a second read.
export async function applyBatch(deltas) {
    if (deltas.size === 0) return [];

    const params = [];
    const values = [];
    for (const [query, delta] of deltas) {
        const a = params.push(query);       // push() returns the new length...
        const b = params.push(delta);       // ...which is the 1-based param index
        values.push(`($${a}, $${b}, now())`);
    }

    const sql = `
    INSERT INTO queries (query, count, updated_at)
    VALUES ${values.join(', ')}
    ON CONFLICT (query)
    DO UPDATE SET count = queries.count + EXCLUDED.count, updated_at = now()
    RETURNING query, count
  `;

    const res = await pool.query(sql, params);
    return res.rows; // [{ query, count: <new total> }]
}

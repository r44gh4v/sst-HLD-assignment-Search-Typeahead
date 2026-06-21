// Dataset loader.
//
// Reads aol_freq_censored.json ([{ query, count }, ...]) and bulk-inserts it
// into Postgres. Used two ways:
//   * imported by the app  -> ensureLoaded() runs on startup, but only if the
//     table is empty (so restarts are fast and don't re-load).
//   * run directly         -> `node data/load-dataset.js [--force]` to load
//     (or force-reload) from the command line.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { pool, countQueries } from '../backend/src/db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// data/aol_freq_censored.json  (overridable via DATASET_PATH env var).
const DATASET = process.env.DATASET_PATH
  || path.resolve(__dirname, 'aol_freq_censored.json');

// Single source of truth for the schema: the same init.sql that Postgres runs
// on first boot (see docker-compose.yml). Reading it here keeps the two paths
// from drifting.
const SCHEMA = fs.readFileSync(path.join(__dirname, 'init.sql'), 'utf8');

const BATCH = 1000;

export async function ensureSchema() {
  await pool.query(SCHEMA);
}

export async function loadDataset({ force = false } = {}) {
  await ensureSchema();

  const existing = await countQueries();
  if (existing > 0 && !force) {
    console.log(`[load] dataset already present (${existing} rows) - skipping.`);
    return existing;
  }

  if (!fs.existsSync(DATASET)) {
    throw new Error(`[load] dataset file not found: ${DATASET}`);
  }

  console.log(`[load] reading ${DATASET} ...`);
  const data = JSON.parse(fs.readFileSync(DATASET, 'utf8')); // [{ query, count }]
  console.log(`[load] inserting ${data.length} rows in batches of ${BATCH} ...`);

  let inserted = 0;
  for (let i = 0; i < data.length; i += BATCH) {
    const slice = data.slice(i, i + BATCH);
    const params = [];
    const values = [];
    for (const row of slice) {
      const q = String(row.query ?? '').toLowerCase();
      if (!q) continue;
      const a = params.push(q);
      const b = params.push(Number(row.count) || 0);
      values.push(`($${a}, $${b})`);
    }
    if (values.length === 0) continue;

    await pool.query(
      `INSERT INTO queries (query, count) VALUES ${values.join(', ')}
       ON CONFLICT (query) DO UPDATE SET count = EXCLUDED.count`,
      params,
    );
    inserted += values.length;
    if (i % (BATCH * 10) === 0) console.log(`[load]   ${inserted}/${data.length}`);
  }

  console.log(`[load] done - ${inserted} queries loaded.`);
  return inserted;
}

// Called by the app on startup. No-op if the table already has data.
export async function ensureLoaded() {
  return loadDataset({ force: false });
}

// CLI entry point: `node data/load-dataset.js [--force]`
const isMain = pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  const force = process.argv.includes('--force');
  loadDataset({ force })
    .then(() => pool.end())
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}

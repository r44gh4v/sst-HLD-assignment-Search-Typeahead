-- Schema for the search-query store.
--
-- `query` is the primary key (lowercased before insert) so that counting the
-- same query twice naturally upserts. The descending index on `count` keeps
-- "top by count" reads fast.
CREATE TABLE IF NOT EXISTS queries (
  query      TEXT PRIMARY KEY,
  count      BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_queries_count ON queries (count DESC);

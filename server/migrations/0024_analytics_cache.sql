-- Short-lived copies of computed call analytics (see data/analytics.ts). The key is a hash of the query, the body is
-- the JSON response. Rows are disposable: they expire by `expires_at` and are cleared when a call log or recording is
-- deleted, and the daily job removes expired ones.
CREATE TABLE analytics_cache (
  key TEXT PRIMARY KEY CHECK (length(key) = 64),
  body TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX analytics_cache_expiry_idx ON analytics_cache(expires_at);

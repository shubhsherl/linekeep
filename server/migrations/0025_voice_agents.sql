-- AI voice agents: dashboard-configured voice vendors (Tuning Voice, any webhook agent) that call customers, and the
-- results they send back. Additive, except that the activity log is rebuilt so its two CHECK lists accept the new
-- 'voice' category and 'agent' target type (SQLite cannot alter a CHECK); every row is copied unchanged.

-- One configured agent. `config` holds the non-secret provider fields; `secrets` is one AES-GCM sealed JSON object
-- (the same cipher as app_settings, the agent id bound in as additional authenticated data). `token_hash` is the
-- SHA-256 of the bearer token the vendor presents when it posts results; the token itself is shown once and not stored.
CREATE TABLE voice_agents (
  id TEXT PRIMARY KEY CHECK (id GLOB 'vag_*'),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  provider TEXT NOT NULL CHECK (length(provider) BETWEEN 1 AND 40),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  config TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(config) AND json_type(config) = 'object'),
  secrets TEXT,
  -- Create a customer for an unknown number that calls in (assigned to the default handler when one is set).
  create_customers INTEGER NOT NULL DEFAULT 1 CHECK (create_customers IN (0, 1)),
  store_transcripts INTEGER NOT NULL DEFAULT 0 CHECK (store_transcripts IN (0, 1)),
  -- Copy the vendor's recording into the private bucket (voice-recordings/) when a result arrives.
  store_recordings INTEGER NOT NULL DEFAULT 0 CHECK (store_recordings IN (0, 1)),
  token_hash TEXT NOT NULL CHECK (length(token_hash) = 64),
  token_created_at TEXT NOT NULL,
  last_result_at TEXT,
  -- Deleting an agent that has calls keeps its history: it is archived (disabled, secrets and token wiped) and hidden.
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- One AI call, requested by Linekeep (placed) or reported by the vendor (received, or placed elsewhere).
-- Phone numbers are normalized "+<digits>"; the unique indexes make result redelivery and call requests idempotent.
CREATE TABLE voice_calls (
  id TEXT PRIMARY KEY CHECK (id GLOB 'vcl_*'),
  agent_id TEXT NOT NULL REFERENCES voice_agents(id),
  customer_id TEXT REFERENCES customers(id),
  direction TEXT NOT NULL CHECK (direction IN ('placed', 'received')),
  phone TEXT CHECK (phone IS NULL OR length(phone) BETWEEN 9 AND 16),
  -- Linekeep's correlation id ("vrq_...") sent to the vendor with a placed call and echoed back in the result.
  request_id TEXT CHECK (request_id IS NULL OR length(request_id) BETWEEN 1 AND 100),
  external_call_id TEXT CHECK (external_call_id IS NULL OR length(external_call_id) BETWEEN 1 AND 200),
  status TEXT NOT NULL CHECK (status IN ('queued', 'in_progress', 'completed', 'failed', 'no_answer', 'busy', 'other')),
  -- An administrator e-mail ("local" in development), an employee id, or NULL for a call the vendor reported.
  requested_by TEXT CHECK (requested_by IS NULL OR length(requested_by) BETWEEN 1 AND 320),
  requested_at TEXT NOT NULL,
  started_at TEXT,
  duration_seconds INTEGER CHECK (duration_seconds IS NULL OR duration_seconds BETWEEN 0 AND 86400),
  summary TEXT CHECK (summary IS NULL OR length(summary) <= 4000),
  outcome TEXT CHECK (outcome IS NULL OR length(outcome) <= 200),
  language TEXT CHECK (language IS NULL OR length(language) <= 40),
  extracted TEXT CHECK (extracted IS NULL OR (json_valid(extracted) AND json_type(extracted) = 'object')),
  qa_score REAL CHECK (qa_score IS NULL OR qa_score BETWEEN 0 AND 100),
  transcript TEXT CHECK (transcript IS NULL OR length(transcript) <= 40000),
  recording_url TEXT CHECK (recording_url IS NULL OR length(recording_url) <= 2000),
  recording_key TEXT,
  -- A fixed reason code when the request could not be handed to the vendor ("vendor_unavailable", ...), never vendor text.
  error_code TEXT CHECK (error_code IS NULL OR length(error_code) <= 60),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX voice_calls_request_idx ON voice_calls(agent_id, request_id) WHERE request_id IS NOT NULL;
CREATE UNIQUE INDEX voice_calls_external_idx ON voice_calls(agent_id, external_call_id) WHERE external_call_id IS NOT NULL;
CREATE INDEX voice_calls_customer_idx ON voice_calls(customer_id, requested_at DESC, id DESC) WHERE customer_id IS NOT NULL;
CREATE INDEX voice_calls_agent_idx ON voice_calls(agent_id, requested_at DESC, id DESC);
CREATE INDEX voice_calls_time_idx ON voice_calls(requested_at DESC, id DESC);

-- Result requests per agent and minute (a fixed window).
CREATE TABLE voice_rate_counters (
  agent_id TEXT PRIMARY KEY,
  window_start TEXT NOT NULL,
  count INTEGER NOT NULL
) WITHOUT ROWID;

-- Activity log: same columns and indexes, wider CHECK lists.
CREATE TABLE activity_log_v2 (
  id TEXT PRIMARY KEY CHECK (id GLOB 'act_*'),
  occurred_at TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('employee', 'admin', 'system', 'customer')),
  actor_id TEXT,
  actor_name TEXT,
  category TEXT NOT NULL CHECK (category IN ('signin', 'device', 'customer', 'whatsapp', 'call', 'admin', 'voice')),
  action TEXT NOT NULL CHECK (length(action) BETWEEN 1 AND 60),
  target_type TEXT CHECK (target_type IS NULL OR target_type IN ('customer', 'employee', 'device', 'call', 'template', 'agent')),
  target_id TEXT,
  target_label TEXT,
  channel TEXT NOT NULL CHECK (channel IN ('app', 'web', 'admin', 'system')),
  details TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details) AND json_type(details) = 'object'),
  ip TEXT,
  user_agent TEXT
);
INSERT INTO activity_log_v2 (id, occurred_at, actor_type, actor_id, actor_name, category, action, target_type, target_id,
    target_label, channel, details, ip, user_agent)
  SELECT id, occurred_at, actor_type, actor_id, actor_name, category, action, target_type, target_id,
    target_label, channel, details, ip, user_agent FROM activity_log;
DROP TABLE activity_log;
ALTER TABLE activity_log_v2 RENAME TO activity_log;
CREATE INDEX activity_log_time_idx ON activity_log(occurred_at DESC, id DESC);
CREATE INDEX activity_log_actor_idx ON activity_log(actor_id, occurred_at DESC);
CREATE INDEX activity_log_category_idx ON activity_log(category, occurred_at DESC);
CREATE INDEX activity_log_target_idx ON activity_log(target_id, occurred_at DESC);

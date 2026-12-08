-- Scheduled customer actions (send a template, place an AI call, or remind an employee at a chosen time), rule-based
-- automation (today: nudge the handler when an interested lead has had no follow-up), and persisted notifications
-- (the device/web feed behind the push payloads). Additive, except that the activity log is rebuilt so its CHECK
-- list accepts two new categories, 'scheduler' and 'automation' (SQLite cannot alter a CHECK); every row is copied
-- unchanged.

-- One action to run once, later, against one customer. `payload` is actionType-specific JSON (see server/README.md).
CREATE TABLE scheduled_actions (
  id TEXT PRIMARY KEY CHECK (id GLOB 'sch_*'),
  customer_id TEXT NOT NULL REFERENCES customers(id),
  action_type TEXT NOT NULL CHECK (action_type IN ('whatsapp_template', 'ai_call', 'notify_employee')),
  run_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'failed', 'canceled')),
  payload TEXT NOT NULL CHECK (json_valid(payload) AND json_type(payload) = 'object'),
  note TEXT CHECK (note IS NULL OR length(note) <= 500),
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ran_at TEXT,
  error_reason TEXT CHECK (error_reason IS NULL OR length(error_reason) <= 300)
);
CREATE INDEX scheduled_actions_due_idx ON scheduled_actions(run_at) WHERE status = 'pending';
CREATE INDEX scheduled_actions_customer_idx ON scheduled_actions(customer_id, run_at DESC);

-- A dashboard-configured rule that watches for a condition and, when it fires for a customer, notifies the
-- handler. Only one `rule_type` exists today; a second would need its own CHECK rebuild (SQLite cannot alter a
-- CHECK), same as `0025_voice_agents.sql` did for the activity log.
CREATE TABLE automation_rules (
  id TEXT PRIMARY KEY CHECK (id GLOB 'aut_*'),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  rule_type TEXT NOT NULL CHECK (rule_type IN ('interested_no_followup')),
  -- interested_no_followup: {"afterHours": number}.
  params TEXT NOT NULL CHECK (json_valid(params) AND json_type(params) = 'object'),
  note TEXT CHECK (note IS NULL OR length(note) <= 300),
  cooldown_hours INTEGER NOT NULL DEFAULT 24 CHECK (cooldown_hours BETWEEN 1 AND 720),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Cooldown and dedupe guard: at most one row per (rule, customer), upserted every time the rule fires for them.
CREATE TABLE automation_rule_log (
  rule_id TEXT NOT NULL REFERENCES automation_rules(id),
  customer_id TEXT NOT NULL REFERENCES customers(id),
  triggered_at TEXT NOT NULL,
  PRIMARY KEY (rule_id, customer_id)
) WITHOUT ROWID;

-- The `interested_no_followup` evaluator bounds its scan to recently completed calls; nothing else reads this order.
CREATE INDEX voice_calls_completed_idx ON voice_calls(updated_at DESC) WHERE status = 'completed';

-- The persisted record behind every push: one row per employee per push, so the device feed, unread badge and
-- mark-read state survive whether or not the push itself was delivered.
CREATE TABLE notifications (
  id TEXT PRIMARY KEY CHECK (id GLOB 'ntf_*'),
  employee_id TEXT NOT NULL REFERENCES employees(id),
  type TEXT NOT NULL CHECK (type IN ('message', 'assigned', 'followup')),
  customer_id TEXT REFERENCES customers(id),
  -- Denormalized: reads sensibly after the customer is renamed or archived.
  customer_name TEXT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  read_at TEXT
);
CREATE INDEX notifications_employee_idx ON notifications(employee_id, created_at DESC, id DESC);
CREATE INDEX notifications_unread_idx ON notifications(employee_id) WHERE read_at IS NULL;

-- Activity log: same columns and indexes, wider category CHECK list.
CREATE TABLE activity_log_v2 (
  id TEXT PRIMARY KEY CHECK (id GLOB 'act_*'),
  occurred_at TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('employee', 'admin', 'system', 'customer')),
  actor_id TEXT,
  actor_name TEXT,
  category TEXT NOT NULL CHECK (category IN ('signin', 'device', 'customer', 'whatsapp', 'call', 'admin', 'voice', 'scheduler', 'automation')),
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

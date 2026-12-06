-- AI voice agents: automatic follow-up when a completed call says the person is interested (assign a handler round-robin,
-- send an intro template, fill a blank district/state). Additive only.

-- The agent's follow-up options as JSON (see src/voice/followup.ts); NULL means the defaults, which are off.
ALTER TABLE voice_agents ADD COLUMN interested_follow_up TEXT
  CHECK (interested_follow_up IS NULL OR (json_valid(interested_follow_up) AND json_type(interested_follow_up) = 'object'));

-- followup_done_at is set once, by a guarded UPDATE, when a result first proves the call interested; a later or repeated
-- delivery finds it set and does nothing. followup_status and followup_reason are fixed codes, never vendor or Meta text.
ALTER TABLE voice_calls ADD COLUMN followup_done_at TEXT;
ALTER TABLE voice_calls ADD COLUMN followup_status TEXT CHECK (followup_status IS NULL OR length(followup_status) <= 40);
ALTER TABLE voice_calls ADD COLUMN followup_reason TEXT CHECK (followup_reason IS NULL OR length(followup_reason) <= 40);
-- The employee the customer was assigned to, or the existing handler when no assignment was needed.
ALTER TABLE voice_calls ADD COLUMN followup_employee_id TEXT REFERENCES employees(id);

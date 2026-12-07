-- AI calls tab: what was asked of the vendor (the note an administrator typed) and what it reported (sentiment), plus an index so
-- the half-hourly job can find recordings still waiting to be copied without scanning the whole table. Additive only.

-- The note typed in Call with AI (<= 500 characters), kept so the call's detail can show what was sent.
ALTER TABLE voice_calls ADD COLUMN request_note TEXT CHECK (request_note IS NULL OR length(request_note) <= 500);
-- The vendor's sentiment word (positive, neutral, negative ...), lower case.
ALTER TABLE voice_calls ADD COLUMN sentiment TEXT CHECK (sentiment IS NULL OR length(sentiment) <= 20);

CREATE INDEX voice_calls_recording_pending_idx ON voice_calls(requested_at)
  WHERE recording_url IS NOT NULL AND recording_key IS NULL;

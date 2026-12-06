-- AI calls: the language an administrator asked the call to start in, as a short code (hi, en, mr, ta, te, kn, bn).
-- NULL means the vendor's default. `voice_calls.language` stays what the vendor reported afterwards.
ALTER TABLE voice_calls ADD COLUMN requested_language TEXT CHECK (requested_language IS NULL OR length(requested_language) <= 10);

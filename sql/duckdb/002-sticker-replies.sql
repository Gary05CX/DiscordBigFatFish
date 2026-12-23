ALTER TABLE turns ADD COLUMN IF NOT EXISTS sticker_id TEXT;
ALTER TABLE turns ADD COLUMN IF NOT EXISTS sticker_cooldown_recorded BOOLEAN DEFAULT false;
UPDATE turns SET sticker_cooldown_recorded = false WHERE sticker_cooldown_recorded IS NULL;

CREATE TABLE IF NOT EXISTS sticker_cooldowns (
  channel_id TEXT NOT NULL REFERENCES channels(id),
  sticker_id TEXT NOT NULL,
  used_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (channel_id, sticker_id)
);
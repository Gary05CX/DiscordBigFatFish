ALTER TABLE turns
  ADD COLUMN sticker_id text,
  ADD COLUMN sticker_cooldown_recorded boolean NOT NULL DEFAULT false;

CREATE TABLE sticker_cooldowns (
  channel_id text NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  sticker_id text NOT NULL,
  used_at timestamptz NOT NULL,
  PRIMARY KEY (channel_id, sticker_id)
);
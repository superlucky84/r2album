-- Add video support columns to images table and staged video tracking (DC-17)

ALTER TABLE images ADD COLUMN media_type TEXT NOT NULL DEFAULT 'image' CHECK (media_type IN ('image', 'video'));
ALTER TABLE images ADD COLUMN duration_ms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE images ADD COLUMN mime_type TEXT NOT NULL DEFAULT 'image/webp';

CREATE INDEX IF NOT EXISTS idx_images_media_taken_desc ON images (media_type, taken_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS staged_videos (
  id TEXT PRIMARY KEY,
  r2_key TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_staged_videos_created ON staged_videos (created_at ASC);

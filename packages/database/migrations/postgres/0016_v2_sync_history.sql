-- The smallest v2 cursor whose entire suffix is still available, per owner.
CREATE TABLE IF NOT EXISTS v2_sync_history (
  owner_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  floor_seq BIGINT NOT NULL CHECK (floor_seq >= 0)
);

-- Previously pruned history cannot be reconstructed from MIN(seq), especially
-- when the feed is empty. Give each existing owner a fresh snapshot boundary
-- using the normal sequence and an unchanged settings record. No domain rows
-- or pending mutations are rewritten. New owners start at zero.
INSERT INTO sync_changes
  (owner_id, entity_type, entity_id, entity_version, operation, snapshot, protocol_version)
SELECT s.owner_id, 'settings', s.owner_id, s.version, 'upsert',
       jsonb_build_object('ownerId', s.owner_id, 'timezone', s.timezone,
                          'weekStartsOn', s.week_starts_on,
                          'defaultCaptureTarget', s.default_capture_target,
                          'version', s.version, 'updatedAt', s.updated_at), 2
FROM user_settings s
WHERE NOT EXISTS (SELECT 1 FROM v2_sync_history h WHERE h.owner_id = s.owner_id);

INSERT INTO v2_sync_history (owner_id, floor_seq)
SELECT owner_id, MAX(seq) FROM sync_changes WHERE protocol_version = 2 GROUP BY owner_id
ON CONFLICT (owner_id) DO NOTHING;

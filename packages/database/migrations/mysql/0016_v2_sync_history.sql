-- Existing owners need one authoritative snapshot. The previous retention
-- process did not persist its progress. Use the feed's own monotonic sequence
-- even if every earlier change was already deleted.
CREATE TABLE IF NOT EXISTS v2_sync_history (
  owner_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  floor_seq BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (owner_id),
  CONSTRAINT v2_sync_history_owner_fk FOREIGN KEY (owner_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB;

INSERT INTO sync_changes
  (owner_id, entity_type, entity_id, entity_version, operation, snapshot, protocol_version)
SELECT s.owner_id, 'settings', s.owner_id, s.version, 'upsert',
       JSON_OBJECT('ownerId', s.owner_id, 'timezone', s.timezone,
                   'weekStartsOn', s.week_starts_on,
                   'defaultCaptureTarget', s.default_capture_target,
                   'version', s.version, 'updatedAt', DATE_FORMAT(s.updated_at, '%Y-%m-%dT%H:%i:%s.%fZ')), 2
FROM user_settings s
WHERE NOT EXISTS (SELECT 1 FROM v2_sync_history h WHERE h.owner_id = s.owner_id);

INSERT INTO v2_sync_history (owner_id, floor_seq)
SELECT c.owner_id, MAX(c.seq) FROM sync_changes c
LEFT JOIN v2_sync_history h ON h.owner_id = c.owner_id
WHERE c.protocol_version = 2 AND h.owner_id IS NULL GROUP BY c.owner_id;

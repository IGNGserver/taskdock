-- MySQL counterpart of PostgreSQL 0015_mcp_access_tokens.sql.
-- Only the SHA-256 hash of the bearer secret is stored; the plaintext token is
-- shown once by the API. Timestamps are DATETIME(6) UTC; UUIDs are CHAR(36).

CREATE TABLE IF NOT EXISTS mcp_access_tokens (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  owner_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  name VARCHAR(120) NOT NULL,
  scopes JSON NOT NULL,
  token_hash VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  expires_at DATETIME(6) NOT NULL,
  last_used_at DATETIME(6) NULL,
  revoked_at DATETIME(6) NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (id),
  UNIQUE KEY mcp_access_tokens_token_hash_uq (token_hash),
  KEY mcp_access_tokens_owner_created_idx (owner_id, created_at, id),
  KEY mcp_access_tokens_expires_idx (expires_at),
  CONSTRAINT mcp_access_tokens_owner_fk FOREIGN KEY (owner_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

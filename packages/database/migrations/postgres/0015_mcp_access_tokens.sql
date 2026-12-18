-- Named, expiring, revocable, owner-bound MCP dedicated tokens for
-- server-side aggregators such as a private MCPHub. Only the SHA-256 hash of
-- the bearer secret is stored; the plaintext token is shown once by the API.
-- No OAuth client, connection, or refresh token is required.

CREATE TABLE IF NOT EXISTS mcp_access_tokens (
  id UUID PRIMARY KEY,
  owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name VARCHAR(120) NOT NULL,
  scopes JSONB NOT NULL,
  token_hash VARCHAR(64) NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS mcp_access_tokens_owner_created_idx
  ON mcp_access_tokens (owner_id, created_at DESC, id);
CREATE INDEX IF NOT EXISTS mcp_access_tokens_expires_idx
  ON mcp_access_tokens (expires_at);

-- MCP OAuth 2.1 authorization server state, revocable connections, scoped
-- tokens, and redacted security audit events. No task content or credentials
-- belong in these tables; refresh tokens/codes/secrets are stored as SHA-256
-- hashes only.

CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
  client_id VARCHAR(128) PRIMARY KEY,
  client_name VARCHAR(200) NOT NULL,
  redirect_uris JSONB NOT NULL,
  application_type VARCHAR(16) NOT NULL DEFAULT 'web',
  token_endpoint_auth_method VARCHAR(32) NOT NULL DEFAULT 'client_secret_basic',
  client_secret_hash VARCHAR(64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT mcp_oauth_clients_application_type_ck CHECK (application_type IN ('web', 'native')),
  CONSTRAINT mcp_oauth_clients_auth_method_ck CHECK (token_endpoint_auth_method IN ('none', 'client_secret_basic', 'client_secret_post'))
);

CREATE TABLE IF NOT EXISTS mcp_connections (
  id UUID PRIMARY KEY,
  owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id VARCHAR(128) NOT NULL REFERENCES mcp_oauth_clients(client_id) ON DELETE CASCADE,
  name VARCHAR(200) NOT NULL,
  scopes JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS mcp_connections_owner_created_idx
  ON mcp_connections (owner_id, created_at DESC, id);

CREATE TABLE IF NOT EXISTS mcp_auth_codes (
  id UUID PRIMARY KEY,
  code_hash VARCHAR(64) NOT NULL UNIQUE,
  client_id VARCHAR(128) NOT NULL REFERENCES mcp_oauth_clients(client_id) ON DELETE CASCADE,
  owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  scopes JSONB NOT NULL,
  code_challenge VARCHAR(128) NOT NULL,
  resource TEXT NOT NULL,
  connection_name VARCHAR(200) NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS mcp_auth_codes_expires_idx ON mcp_auth_codes (expires_at);

CREATE TABLE IF NOT EXISTS mcp_refresh_tokens (
  id UUID PRIMARY KEY,
  connection_id UUID NOT NULL REFERENCES mcp_connections(id) ON DELETE CASCADE,
  owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id VARCHAR(128) NOT NULL REFERENCES mcp_oauth_clients(client_id) ON DELETE CASCADE,
  token_hash VARCHAR(64) NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  replaced_by_id UUID,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS mcp_refresh_tokens_connection_idx
  ON mcp_refresh_tokens (connection_id, created_at DESC);
CREATE INDEX IF NOT EXISTS mcp_refresh_tokens_expires_idx
  ON mcp_refresh_tokens (expires_at);

CREATE TABLE IF NOT EXISTS mcp_audit_events (
  id UUID PRIMARY KEY,
  owner_id UUID REFERENCES users(id) ON DELETE SET NULL,
  client_id VARCHAR(128),
  connection_id UUID,
  event VARCHAR(80) NOT NULL,
  tool_name VARCHAR(80),
  outcome VARCHAR(16) NOT NULL,
  request_id VARCHAR(80),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS mcp_audit_events_owner_created_idx
  ON mcp_audit_events (owner_id, created_at DESC, id);
CREATE INDEX IF NOT EXISTS mcp_audit_events_created_idx
  ON mcp_audit_events (created_at);

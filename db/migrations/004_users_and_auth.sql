-- 004_users_and_auth.sql
-- Adds tenant-scoped users, role-based permissions, and actor attribution columns.

CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email text NOT NULL,
  display_name text NOT NULL,
  role text NOT NULL DEFAULT 'reviewer' CHECK (role IN ('viewer', 'reviewer', 'admin')),
  api_token_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, email)
);

CREATE INDEX IF NOT EXISTS users_token_hash_idx
  ON users (api_token_hash)
  WHERE api_token_hash IS NOT NULL;

INSERT INTO users (id, tenant_id, email, display_name, role)
VALUES (
  '00000000-0000-4000-8000-000000000010',
  '00000000-0000-4000-8000-000000000001',
  'dev@ledgerlens.local',
  'Local Workspace Reviewer',
  'admin'
)
ON CONFLICT (id) DO NOTHING;

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS uploaded_by uuid REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE extraction_results
  ADD COLUMN IF NOT EXISTS created_by uuid REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE validation_findings
  ADD COLUMN IF NOT EXISTS resolved_by uuid REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE corrections
  ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE audit_events
  ADD COLUMN IF NOT EXISTS actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL;

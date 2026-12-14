CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO tenants (id, name)
VALUES ('00000000-0000-4000-8000-000000000001', 'Local Workspace')
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  original_filename text NOT NULL,
  storage_key text NOT NULL,
  detected_mime text NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
  sha256 text NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('uploaded','queued','processing','completed','needs_review','failed','cancelled')),
  page_count integer,
  progress_done integer NOT NULL DEFAULT 0,
  progress_total integer,
  failure_code text,
  failure_message text,
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  current_result_id uuid,
  UNIQUE (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS processing_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  attempt_number integer NOT NULL,
  status text NOT NULL CHECK (status IN ('queued','processing','completed','failed')),
  stage text NOT NULL DEFAULT 'queued',
  started_at timestamptz,
  finished_at timestamptz,
  duration_ms bigint,
  pages_processed integer NOT NULL DEFAULT 0,
  error_code text,
  error_message text,
  retryable boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, attempt_number),
  UNIQUE (tenant_id, document_id, id)
);

CREATE TABLE IF NOT EXISTS jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  attempt_id uuid NOT NULL REFERENCES processing_attempts(id) ON DELETE CASCADE,
  kind text NOT NULL DEFAULT 'process_document',
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','processing','completed','failed')),
  available_at timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  locked_by text,
  lease_expires_at timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 3,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS jobs_claim_idx ON jobs (status, available_at, created_at);
CREATE INDEX IF NOT EXISTS documents_tenant_status_idx ON documents (tenant_id, status, uploaded_at DESC);
CREATE INDEX IF NOT EXISTS documents_invoice_lookup_idx ON documents (tenant_id, sha256);

CREATE TABLE IF NOT EXISTS document_pages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  page_number integer NOT NULL,
  text_content text NOT NULL DEFAULT '',
  text_source text NOT NULL,
  confidence numeric(5,4),
  metadata jsonb NOT NULL DEFAULT '{}',
  search_vector tsvector GENERATED ALWAYS AS (to_tsvector('simple', coalesce(text_content, ''))) STORED,
  UNIQUE (document_id, page_number)
);
CREATE INDEX IF NOT EXISTS document_pages_search_idx ON document_pages USING gin(search_vector);

CREATE TABLE IF NOT EXISTS extraction_results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  revision integer NOT NULL,
  invoice_number text,
  invoice_date date,
  supplier_name text,
  customer_name text,
  subtotal numeric(18,4),
  tax_amount numeric(18,4),
  total_amount numeric(18,4),
  currency char(3),
  overall_confidence numeric(5,4),
  raw_json jsonb NOT NULL DEFAULT '{}',
  schema_version text NOT NULL DEFAULT 'invoice-v1',
  provider text NOT NULL DEFAULT 'mock',
  model text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, revision),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, document_id, id)
);
ALTER TABLE documents ADD CONSTRAINT documents_current_result_fk
  FOREIGN KEY (tenant_id, id, current_result_id) REFERENCES extraction_results (tenant_id, document_id, id) ON DELETE SET NULL (current_result_id);
CREATE INDEX IF NOT EXISTS extraction_supplier_idx ON extraction_results (tenant_id, supplier_name);
CREATE INDEX IF NOT EXISTS extraction_invoice_num_idx ON extraction_results (tenant_id, invoice_number);
CREATE INDEX IF NOT EXISTS extraction_date_idx ON extraction_results (tenant_id, invoice_date DESC);

CREATE TABLE IF NOT EXISTS line_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  result_id uuid NOT NULL REFERENCES extraction_results(id) ON DELETE CASCADE,
  line_number integer NOT NULL,
  description text,
  quantity numeric(18,4),
  unit_price numeric(18,4),
  amount numeric(18,4),
  tax_amount numeric(18,4),
  currency char(3),
  confidence numeric(5,4),
  evidence jsonb NOT NULL DEFAULT '[]',
  UNIQUE (result_id, line_number)
);
ALTER TABLE line_items ADD CONSTRAINT line_items_tenant_result_fk
  FOREIGN KEY (tenant_id, result_id) REFERENCES extraction_results (tenant_id, id) ON DELETE CASCADE;

CREATE TABLE IF NOT EXISTS validation_findings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  result_id uuid REFERENCES extraction_results(id) ON DELETE CASCADE,
  code text NOT NULL,
  severity text NOT NULL CHECK (severity IN ('info','warning','error')),
  field_path text,
  message text NOT NULL,
  expected jsonb,
  observed jsonb,
  evidence jsonb NOT NULL DEFAULT '[]',
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','dismissed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);
ALTER TABLE validation_findings ADD CONSTRAINT findings_tenant_document_fk
  FOREIGN KEY (tenant_id, document_id) REFERENCES documents (tenant_id, id) ON DELETE CASCADE;
ALTER TABLE validation_findings ADD CONSTRAINT findings_tenant_result_fk
  FOREIGN KEY (tenant_id, result_id) REFERENCES extraction_results (tenant_id, id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS findings_open_idx ON validation_findings (tenant_id, status, severity);

CREATE TABLE IF NOT EXISTS corrections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  result_id uuid NOT NULL REFERENCES extraction_results(id) ON DELETE CASCADE,
  field_path text NOT NULL,
  old_value jsonb,
  new_value jsonb,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE corrections ADD CONSTRAINT corrections_tenant_document_fk
  FOREIGN KEY (tenant_id, document_id) REFERENCES documents (tenant_id, id) ON DELETE CASCADE;
ALTER TABLE corrections ADD CONSTRAINT corrections_tenant_result_fk
  FOREIGN KEY (tenant_id, result_id) REFERENCES extraction_results (tenant_id, id) ON DELETE CASCADE;

CREATE TABLE IF NOT EXISTS audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  document_id uuid REFERENCES documents(id) ON DELETE CASCADE,
  event_type text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE audit_events ADD CONSTRAINT audit_tenant_document_fk
  FOREIGN KEY (tenant_id, document_id) REFERENCES documents (tenant_id, id) ON DELETE CASCADE;

ALTER TABLE processing_attempts ADD CONSTRAINT attempts_tenant_document_fk
  FOREIGN KEY (tenant_id, document_id) REFERENCES documents (tenant_id, id) ON DELETE CASCADE;
ALTER TABLE jobs ADD CONSTRAINT jobs_tenant_document_fk
  FOREIGN KEY (tenant_id, document_id) REFERENCES documents (tenant_id, id) ON DELETE CASCADE;
ALTER TABLE jobs ADD CONSTRAINT jobs_tenant_attempt_fk
  FOREIGN KEY (tenant_id, document_id, attempt_id) REFERENCES processing_attempts (tenant_id, document_id, id) ON DELETE CASCADE;
ALTER TABLE document_pages ADD CONSTRAINT pages_tenant_document_fk
  FOREIGN KEY (tenant_id, document_id) REFERENCES documents (tenant_id, id) ON DELETE CASCADE;
ALTER TABLE extraction_results ADD CONSTRAINT results_tenant_document_fk
  FOREIGN KEY (tenant_id, document_id) REFERENCES documents (tenant_id, id) ON DELETE CASCADE;

CREATE TABLE IF NOT EXISTS schema_migrations (
  name text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

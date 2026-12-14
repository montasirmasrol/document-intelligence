-- 003_cross_verification_and_semantic.sql
-- Adds multi-row Excel/CSV ledger storage, PDF-PDF / PDF-Excel cross-verification links,
-- and portable PostgreSQL vector embeddings + cosine similarity for semantic search.

CREATE TABLE IF NOT EXISTS document_ledger_rows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  result_id uuid NOT NULL REFERENCES extraction_results(id) ON DELETE CASCADE,
  row_number integer NOT NULL,
  sheet_name text,
  invoice_number text NOT NULL,
  normalized_invoice_number text NOT NULL,
  invoice_date date,
  supplier_name text,
  customer_name text,
  subtotal numeric(18,4),
  tax_amount numeric(18,4),
  total_amount numeric(18,4),
  currency char(3),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ledger_rows_lookup_idx
  ON document_ledger_rows (tenant_id, normalized_invoice_number);
CREATE INDEX IF NOT EXISTS ledger_rows_doc_result_idx
  ON document_ledger_rows (document_id, result_id);

CREATE TABLE IF NOT EXISTS cross_verifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  source_document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  source_result_id uuid NOT NULL REFERENCES extraction_results(id) ON DELETE CASCADE,
  target_document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  target_ledger_row_id uuid REFERENCES document_ledger_rows(id) ON DELETE CASCADE,
  comparison_kind text NOT NULL CHECK (comparison_kind IN ('pdf_pdf', 'pdf_excel', 'doc_doc')),
  status text NOT NULL CHECK (status IN ('verified', 'mismatch', 'duplicate')),
  invoice_number text NOT NULL,
  counterpart_filename text,
  discrepancies jsonb NOT NULL DEFAULT '[]',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS cross_verifications_source_idx
  ON cross_verifications (tenant_id, source_document_id, source_result_id);
CREATE INDEX IF NOT EXISTS cross_verifications_target_idx
  ON cross_verifications (tenant_id, target_document_id);

CREATE TABLE IF NOT EXISTS document_embeddings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  chunk_index integer NOT NULL DEFAULT 0,
  chunk_text text NOT NULL,
  provider text NOT NULL DEFAULT 'local',
  model text NOT NULL DEFAULT 'semantic-hash-256',
  dimensions integer NOT NULL,
  embedding real[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS document_embeddings_tenant_doc_idx
  ON document_embeddings (tenant_id, document_id);

-- Portable pure-PostgreSQL dot product for L2-normalized vectors (works on every PG 14-17 host without requiring superuser C extensions)
CREATE OR REPLACE FUNCTION vector_dot_product(a real[], b real[])
RETURNS double precision
LANGUAGE sql
IMMUTABLE
STRICT
PARALLEL SAFE
AS $$
  SELECT coalesce(sum((a[i])::double precision * (b[i])::double precision), 0.0)
  FROM generate_subscripts(a, 1) AS s(i)
  WHERE i <= coalesce(array_length(b, 1), 0);
$$;

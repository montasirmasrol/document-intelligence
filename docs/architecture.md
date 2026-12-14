# Document Intelligence System — Architecture

## 1. Goals and constraints

Build an auditable application that accepts batches of business documents, extracts invoice data, validates it, and makes results searchable. The first release targets PDFs (digital and scanned), JPG/PNG/TIFF, XLSX/XLS, and CSV. A PDF may contain about 1,000 pages, so ingestion must be asynchronous, bounded, resumable at document/page level, and isolated from web request handling.

**Preferred stack:** Next.js with TypeScript for the web application and REST API; PostgreSQL for durable data and keyword search; a separate TypeScript worker for expensive file processing. Use PostgreSQL full-text search initially. Keep OCR, extraction, and embeddings behind provider interfaces so providers can be swapped without changing the data model.

**Five-day delivery principle:** ship a reliable end-to-end vertical slice first (upload → queued job → extraction → validation → review/search), then expand file and quality coverage. Do not claim accuracy or throughput until measured on a labeled corpus.

## 2. System context and components

```mermaid
flowchart LR
  U[Reviewer] --> W[Next.js web UI]
  C[API client] --> API[Next.js REST API]
  W --> API
  API --> PG[(PostgreSQL)]
  API --> OS[(Private object storage\nS3-compatible)]
  API --> Q[Durable job queue\nPostgres-backed initially]
  Q --> WK[TypeScript worker]
  WK --> OS
  WK --> PARSE[Format adapters\nPDF / image / spreadsheet]
  PARSE --> OCR[OCR provider adapter]
  PARSE --> LLM[Structured extraction adapter]
  WK --> PG
  WK --> Q
  API --> PG
```

### Runtime responsibilities

- **Next.js web:** upload form with multi-file progress, batch/job status, document detail and page/text preview, extracted-field editor, validation/review queue, and search.
- **Next.js API:** authenticate/authorize, validate requests, stream uploads to private storage, create database records and jobs transactionally, expose status/results/search/corrections/retry. It does not run OCR or call the LLM inline.
- **PostgreSQL:** source of truth for tenant/user metadata, document lifecycle, extracted text, structured invoice results, validation findings, corrections, processing attempts, and audit events. Use `tsvector` for initial keyword search. Add `pgvector` only when semantic search is implemented and evaluated.
- **Queue:** durable at-least-once work delivery. The five-day baseline can use a PostgreSQL jobs table with `FOR UPDATE SKIP LOCKED`; a Redis/BullMQ adapter is a scale-out option. Queue messages carry IDs, never document contents.
- **Worker:** claims jobs with leases, checks cancellation and limits, downloads private objects, detects type, processes pages/sheets in bounded chunks, persists checkpoints, and retries only transient failures. Worker concurrency and page-level parallelism are configurable.
- **Storage:** private S3-compatible object storage for originals and optional rendered previews. Store object key, size, checksum, and detected MIME type in PostgreSQL. Local development may use a private filesystem adapter.
- **Provider adapters:** PDF text extraction, OCR, spreadsheet parsing, and LLM structured extraction are interfaces. Each result records provider/model/version and confidence/evidence. The system must support a deterministic mock provider for tests and demos.

## 3. Processing flow and failure handling

1. API validates authentication, allowed extension, size limits, and batch count; streams each file to quarantine/private storage while calculating SHA-256. Do not trust client MIME type or filename.
2. In one database transaction, create `documents`, initial `processing_attempts`, and `jobs`. Return `202 Accepted` with document and job IDs. Idempotency keys prevent duplicate submissions after client retries.
3. Worker claims a job under a lease. It verifies the object checksum and detects actual file type (magic bytes). Enforce archive expansion, page, pixel, sheet, row, and runtime limits; reject encrypted/unsupported/corrupt files with a useful failure code.
4. Adapter extracts native PDF text when available. For image-only/low-text pages, rasterize and OCR. Persist page text and page metadata incrementally so a 1,000-page job can resume. Image OCR applies orientation correction and safe preprocessing; poor confidence becomes a review finding rather than fabricated text.
5. Spreadsheet adapter reads every sheet, preserves sheet/row/cell provenance, and converts tabular content into extraction context. CSV encoding/delimiter detection is bounded and recorded. Formula values are read from cached results where available; missing cached values are surfaced.
6. Extraction requests a strict JSON schema for invoice header and line items, with `null` for absent/uncertain values and evidence references for populated values. Validate schema before persistence. Never treat model output as trusted executable content.
7. Deterministic validation checks required fields, numeric ranges, arithmetic tolerances, currency consistency, duplicate candidates, and source evidence. Findings are persisted with severity and review state. A duplicate candidate is not auto-deleted or silently merged.
8. Persist result, findings, searchable text, attempt metrics, and terminal status. Notify UI by polling initially; add SSE/websocket later only if necessary.
9. Reviewer edits are versioned corrections with actor, timestamp, old/new value, and optional reason. Corrections create a new result revision and trigger validation again.
10. Retry creates a new attempt/job linked to the same document; preserve prior errors and results. Retry only transient/internal failures automatically with bounded exponential backoff and jitter.

### Lifecycle

`uploaded → queued → processing → completed | needs_review | failed | cancelled`

`needs_review` means extraction completed with one or more blocking/uncertain findings. A document with no findings can be `completed`. Track progress as pages/sheets/units completed and total where known; do not claim page-level percentages for formats where the total cannot be determined yet.

## 4. Logical data model

All timestamps are UTC (`timestamptz`). IDs are UUIDs. Tenant scoping is included from the start, even if the first demo has one tenant. Every tenant-owned query must filter by `tenant_id`; PostgreSQL row-level security can be enabled as defense in depth.

### Entity relationship diagram

```mermaid
erDiagram
  TENANTS ||--o{ USERS : has
  TENANTS ||--o{ DOCUMENTS : owns
  USERS ||--o{ DOCUMENTS : uploads
  DOCUMENTS ||--o{ PROCESSING_ATTEMPTS : runs
  DOCUMENTS ||--o{ DOCUMENT_PAGES : contains
  DOCUMENTS ||--o{ EXTRACTION_RESULTS : produces
  EXTRACTION_RESULTS ||--o{ LINE_ITEMS : contains
  DOCUMENTS ||--o{ VALIDATION_FINDINGS : raises
  DOCUMENTS ||--o{ JOBS : schedules
  DOCUMENTS ||--o{ AUDIT_EVENTS : records
  USERS ||--o{ CORRECTIONS : makes
  EXTRACTION_RESULTS ||--o{ CORRECTIONS : revises
```

### Tables and key columns

| Table | Key columns and purpose |
|---|---|
| `tenants` | `id`, `name`, `created_at`; isolation boundary. |
| `users` | `id`, `tenant_id`, external auth subject, `email`, `role`, `created_at`; unique `(tenant_id, auth_subject)`. Do not store passwords if an identity provider is used. |
| `documents` | `id`, `tenant_id`, `uploaded_by`, `original_filename`, `storage_key`, `detected_mime`, `size_bytes`, `sha256`, `status`, `page_count`, `progress_done`, `progress_total`, `uploaded_at`, `completed_at`, `failure_code`, `failure_message`, `current_result_id`. Unique `(tenant_id, sha256)` may be used for duplicate detection but should not prevent intentionally re-uploading; prefer non-unique index plus explicit duplicate policy. |
| `document_pages` | `id`, `tenant_id`, `document_id`, `page_number`, `text`, `text_source` (`native_pdf`/`ocr`/`sheet`), `ocr_confidence`, `language`, `metadata` JSONB, `search_vector` TSVECTOR. Unique `(document_id, page_number)`; spreadsheet rows can be represented as logical pages/segments with provenance metadata. |
| `extraction_results` | `id`, `tenant_id`, `document_id`, `revision`, `invoice_number`, `invoice_date` (DATE), `supplier_name`, `customer_name`, `subtotal`, `tax_amount`, `total_amount` (NUMERIC, never float), `currency` (ISO-like code), `overall_confidence`, `raw_json` JSONB, `schema_version`, `provider`, `model`, `created_at`, `created_by`. Nullable invoice values represent unknown/missing values. Unique `(document_id, revision)`. |
| `line_items` | `id`, `tenant_id`, `result_id`, `line_number`, `description`, `quantity` NUMERIC, `unit_price` NUMERIC, `amount` NUMERIC, `tax_amount` NUMERIC, `currency`, `confidence`, `evidence` JSONB. Preserve original line ordering. |
| `validation_findings` | `id`, `tenant_id`, `document_id`, `result_id`, `code`, `severity`, `field_path`, `message`, `expected` JSONB, `observed` JSONB, `evidence` JSONB, `status` (`open`/`resolved`/`dismissed`), `created_at`, `resolved_by`, `resolved_at`. |
| `processing_attempts` | `id`, `tenant_id`, `document_id`, `attempt_number`, `status`, `stage`, `provider_metadata` JSONB, `started_at`, `finished_at`, `duration_ms`, `pages_processed`, `error_code`, `error_message`, `retryable`. Unique `(document_id, attempt_number)`. |
| `jobs` | `id`, `tenant_id`, `document_id`, `attempt_id`, `kind`, `status`, `priority`, `available_at`, `locked_at`, `locked_by`, `lease_expires_at`, `attempts`, `max_attempts`, `last_error`, `created_at`, `updated_at`. Index for claim `(status, available_at, priority)`; use transactional leases. |
| `corrections` | `id`, `tenant_id`, `document_id`, `result_id`, `user_id`, `field_path`, `old_value` JSONB, `new_value` JSONB, `reason`, `created_at`; append-only audit of reviewer changes. |
| `audit_events` | `id`, `tenant_id`, `actor_user_id`, `document_id`, `event_type`, `details` JSONB, `created_at`; append-only access/correction/retry lifecycle history. |
| `upload_idempotency` | `tenant_id`, `idempotency_key`, `request_sha256`, `response` JSONB, `created_at`; guarantees safe retry replay on `POST /api/v1/documents`. |
| `document_ledger_rows` | `id`, `tenant_id`, `document_id`, `result_id`, `row_number`, `sheet_name`, `invoice_number`, `normalized_invoice_number`, `invoice_date`, `supplier_name`, `subtotal`, `tax_amount`, `total_amount`, `currency`; indexes multi-row Excel/CSV ledgers for `PDF ↔ Excel` cross-verification. |
| `cross_verifications` | `id`, `tenant_id`, `source_document_id`, `source_result_id`, `target_document_id`, `target_ledger_row_id`, `comparison_kind` (`pdf_pdf`/`pdf_excel`/`doc_doc`), `status` (`verified`/`mismatch`/`duplicate`), `invoice_number`, `counterpart_filename`, `discrepancies` JSONB. |
| `document_embeddings` | `id`, `tenant_id`, `document_id`, `chunk_index`, `chunk_text`, `provider`, `model`, `dimensions`, `embedding` `real[]`; powers portable cosine vector similarity (`vector_dot_product`) for semantic & hybrid search alongside `tsvector` keyword search. |

### PostgreSQL design notes

- Use `NUMERIC(18,4)` for money/quantity values (choose currency-specific scale only if required); do arithmetic in decimal-safe code and define a documented rounding tolerance.
- Use foreign keys with tenant consistency (composite keys or application checks) to prevent cross-tenant references. Add indexes on `(tenant_id, status, uploaded_at DESC)`, `(tenant_id, document_id)`, invoice number, supplier, date, open findings, and job claim fields.
- Store raw provider response only when needed for audit/debugging, with secrets/PII scrubbing and retention controls. Prefer normalized fields plus versioned JSONB payload for forward compatibility.
- Build a weighted `tsvector` from filename, extracted invoice fields, and page text. GIN index it; use parameterized `websearch_to_tsquery` and tenant filters. Semantic search is a later enhancement with a `document_embeddings` table keyed by document/page and model version if `pgvector` is installed.
- Configure retention/deletion for original files, page text, and audit records. Deletion must remove objects and relational data according to tenant policy, including backups where feasible.

## 5. API outline

Prefix: `/api/v1`. JSON errors use a stable `{ error: { code, message, details? }, requestId }` envelope. Uploads use multipart/form-data; responses are tenant-scoped.

| Method and path | Behavior |
|---|---|
| `POST /documents` | Upload multiple files; `202` with `batchId` and document IDs/status URLs. Support idempotency key. |
| `GET /documents` | Paginated filter by status, supplier, invoice number/date, upload date, finding severity, and keyword query. |
| `GET /documents/:id` | Metadata, current status/progress, latest result, findings, and attempt summary. |
| `GET /documents/:id/pages` | Paginated page/sheet text and provenance; optionally omit full text in list views. |
| `GET /documents/:id/status` | Lightweight status/progress endpoint for polling. |
| `GET /documents/:id/attempts` | Processing history and sanitized failure details. |
| `POST /documents/:id/reprocess` | Queue a new processing attempt; optionally select a supported pipeline version. |
| `PATCH /documents/:id/result` | Validate and save reviewer corrections as a new immutable result revision; return recalculated findings. |
| `POST /documents/:id/findings/:findingId/resolve` | Resolve or dismiss a finding with actor and optional reason. |
| `GET /search` | Keyword search across extracted text and indexed invoice fields; return snippets, IDs, and match metadata. |
| `GET /health` and `/ready` | Liveness and dependency readiness, without leaking configuration/secrets. |

Use OpenAPI as the API contract. Validate all inputs with a runtime schema (e.g. Zod); set upload and pagination limits; authorize every document access by tenant and role.

## 6. Extraction, validation, search behavior

### Extraction contract

Version a JSON schema containing invoice header fields and line items. Each extracted field should be represented internally with `value`, `confidence` (nullable), `evidence` (page/sheet/cell and text span where available), and optional `status` (`present`, `missing`, `uncertain`). API output may present a concise value view plus provenance. Missing/uncertain values are `null`; the model must not infer from unrelated documents. Currency is not inferred from locale alone. Keep the exact source text and model/provider/version for audit.

### Validation rules

- Missing invoice number/date/supplier/total → finding; severity configurable by workflow.
- Negative or non-finite values, implausible dates, malformed currency, and inconsistent currency across line items → finding.
- `subtotal ≈ sum(line item amounts)`, `total ≈ subtotal + tax` (and explicitly modeled discounts/fees where present); use decimal arithmetic and a configured tolerance. Do not assume tax is the only adjustment when evidence indicates otherwise.
- Duplicate candidate: same tenant and normalized supplier + invoice number; optionally include currency/total/date. Mark candidate pair and request review; never silently merge.
- Low OCR/extraction confidence or missing field evidence → review finding. Record which rule fired and the observed/expected values.

### Search

Release one supports exact filters and PostgreSQL full-text search. Normalize invoice number for search while retaining original display value. Highlight matched snippets and return source page/sheet. Semantic/vector ranking is out of the first vertical slice unless the evaluation set justifies it; adding embeddings without an evaluation target would add cost without proving value.

## 7. Security, privacy, and reliability

- Authenticate through a maintained OIDC provider; enforce tenant and role checks on every route and worker query. Use least-privilege database/object-store credentials.
- Treat documents and extracted text as untrusted input. Protect against prompt injection by delimiting source content and instructing the model to extract data only; never let document text invoke tools or affect system policy.
- Validate content by magic bytes, extension allowlist, size/page/pixel/row caps, malware scanning where available, and safe parser settings. Keep objects private and issue short-lived signed URLs only when needed.
- Apply upload rate limits, request size limits, CSRF protection for cookie auth, secure headers, and secrets via environment/secret manager. Avoid logging raw document contents or full PII.
- Queue operations are idempotent; use leases/heartbeats and unique attempt numbers. Persist page checkpoints so retry does not repeat completed OCR unnecessarily. Distinguish permanent input failures from transient provider/network errors.
- Set provider timeouts, concurrency limits, circuit breakers, and per-tenant quotas. Capture structured logs and metrics for queue latency, pages/minute, stage duration, retry count, and failure codes.
- Back up PostgreSQL and object storage; document recovery and retention. Provide request IDs and trace job/attempt IDs across API and worker logs.

## 8. Deployment shape

For the five-day submission, use a Docker Compose development environment: Next.js app, worker, PostgreSQL, and local S3-compatible storage if practical. Keep web and worker in separate processes/images from the same TypeScript codebase. Production can deploy web and worker independently, managed PostgreSQL/object storage, and a managed durable queue. Apply database migrations at deploy time; run health/readiness checks and graceful worker shutdown.

## 9. Evaluation and acceptance criteria

Create a labeled set split by file type and quality, with ground truth for header fields, line items, validation outcomes, and document-level success. Keep a held-out evaluation set. Report:

- Field exact-match/normalized accuracy (invoice number, date, supplier/customer, currency), numeric absolute/relative error for amounts, and line-item precision/recall or row-level exact match.
- Validation precision/recall on labeled issues and duplicate candidates.
- End-to-end success/failure/review rates, broken down by PDF digital/scanned, image, spreadsheet, page count, and corruption category.
- p50/p95 processing time and throughput, split into queue wait, extraction/OCR, and total time; include provider/model and hardware/configuration.
- Manual review rate and confidence calibration where sample size allows.

No target accuracy is asserted before measurement. Acceptance for the demo: each supported format has representative success and failure examples; processing survives restart/retry; review edits are auditable; search filters are tenant-scoped; and reported metrics are from the actual labeled run.

## 10. Initial implementation status and known limits

The current code is a local development prototype implementing upload, a Postgres polling/lease queue, a local filesystem storage adapter, incremental page text writes, a basic review UI, reprocessing, and versioned field corrections. The actual extractor is a deterministic labeled-field baseline (`provider=mock`); no LLM, embeddings, OIDC authentication, cloud storage, or role management is connected. A seeded local tenant is used by the UI and API, so the app must remain on a trusted development machine until authentication and tenant provisioning are implemented.

The upload API bounds request-body bytes before `request.formData()` and applies per-file limits, but buffers the bounded batch in memory and does not stream directly to object storage. PDF pages are parsed and persisted one at a time; retry resumes from saved page text. OCR is used for scanned pages and confidence below the review threshold creates a finding. Spreadsheet workbooks and CSV files are loaded into memory before sheet/row limits can be checked. Search currently uses `ILIKE` for filename/invoice fields and a generated GIN-indexed `tsvector` for page text. Field evidence is not yet captured, and line-item extraction is not implemented.

These limits are deliberate boundaries for the initial vertical slice and are not production readiness claims. Complete the authentication, bounded streaming/object storage, true schema/evidence-backed extraction, spreadsheet resource limits, and measured evaluation work before handling sensitive financial workloads.

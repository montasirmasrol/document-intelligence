# Implementation Plan

## Delivery strategy

Build an end-to-end, reviewable vertical slice before adding breadth. Keep API and worker in one TypeScript codebase, with separate processes. Use PostgreSQL as the source of truth and a Postgres-backed queue for the initial submission so the required stack stays small. Provider interfaces and deterministic fixtures keep external AI/OCR credentials optional for development and tests.

## Five-day schedule

### Day 1 — Foundation and contracts

- Initialize Next.js App Router + TypeScript repository, lint/typecheck scripts, environment validation, Docker Compose, PostgreSQL migrations, and local object storage adapter.
- Implement tenant/user/document/job/result/finding/attempt/audit schema and seed data.
- Define OpenAPI contract, runtime request/response schemas, status lifecycle, extraction JSON schema, and provider interfaces.
- Confirm a representative fixture corpus and annotation format; record source/license and ground-truth provenance.

**Exit:** app and worker boot locally; migrations run from a clean database; schema/API contract checked in; one upload can be stored and represented as a queued document.

### Day 2 — Ingestion and document adapters

- Implement batch upload with limits, checksum, MIME sniffing, safe object keys, idempotency, job creation, and status API.
- Implement worker leasing/retry and attempt history.
- Add PDF text extraction; page checkpointing; image preprocessing/OCR adapter; XLSX/XLS and CSV extraction with sheet/row provenance. Add bounded handling for TIFF and large/multi-page PDFs.
- Map encrypted/corrupt/unsupported/oversized inputs to stable actionable failure codes.

**Exit:** each file class has a fixture and successful path; malformed and over-limit fixtures fail cleanly; restart/retry does not lose status or duplicate results.

### Day 3 — Extraction and validation

- Implement invoice extraction provider adapter with strict schema validation, evidence/provenance, null semantics, timeouts, and deterministic mock provider.
- Add arithmetic, required-field, date/currency, duplicate-candidate, and confidence/evidence validation rules.
- Persist versioned extraction results, ordered line items, findings, and provider metrics.
- Add retry/reprocess endpoint with attempt history and safe transient retry policy.

**Exit:** fixture documents produce structured JSON; invalid model output is rejected safely; missing information remains null; findings identify the specific rule and evidence.

### Day 4 — Review UI, corrections, and search

- Build upload/batch status UI, processing list, document detail, extracted-field and line-item review, text/provenance preview, findings, and correction workflow.
- Implement correction revisions, audit events, finding resolution, polling, keyword/full-text search, filters, pagination, and snippets.
- Apply authentication/tenant authorization boundary and verify UI/API scoping.

**Exit:** user can complete upload → monitor → review/correct → find document flow from browser; correction is versioned and revalidated.

### Day 5 — Hardening, evaluation, and handoff

- Add automated tests for adapters, validation, API lifecycle, tenancy, retries, and failure modes. Run migration/type/lint/test commands and record results.
- Run labeled evaluation, calculate field/line-item/validation metrics and p50/p95 processing times; document environment, model/provider, dataset size, limitations, and failures.
- Add operational/security notes, architecture/schema references, setup instructions, sample env file, and demo walkthrough script/recording.
- Fix highest-impact issues found in the run; verify clean setup from the README.

**Exit:** repository is reproducible from documented steps; tests and actual metrics are reported; walkthrough demonstrates a realistic successful and review-required case.

## Proposed repository layout

```text
.
├── app/                         # Next.js pages and route handlers
│   ├── (workspace)/             # authenticated application UI
│   └── api/v1/                  # REST endpoints
├── components/                  # upload, progress, review, search UI
├── lib/
│   ├── auth/                    # identity and authorization
│   ├── db/                      # client, queries, migrations
│   ├── storage/                 # private object storage interface/adapters
│   ├── queue/                   # queue contract and Postgres implementation
│   ├── documents/               # MIME, normalization, orchestration
│   ├── adapters/                # pdf, image/OCR, workbook, CSV
│   ├── extraction/              # schema, prompts, provider adapters
│   ├── validation/              # deterministic invoice rules
│   └── search/                  # filters and PostgreSQL full-text search
├── worker/                      # worker entry point and job handlers
├── db/migrations/               # versioned SQL migrations
├── tests/                       # unit, integration, API, fixture tests
├── eval/                        # labeled manifest, runner, metric reports
├── fixtures/                    # synthetic/redacted samples only
├── docs/                        # architecture and operational docs
├── docker-compose.yml
├── .env.example
└── README.md
```

Adjust the layout only when a selected library requires a conventional structure; keep parsing/provider boundaries explicit and avoid putting business rules in route handlers or React components.

## Initial technology choices

| Concern | Initial choice | Reason / replacement path |
|---|---|---|
| Web/API | Next.js App Router, TypeScript, REST route handlers | One deployable codebase and typed contracts; worker remains a separate process. |
| Runtime validation | Zod | Runtime-safe parsing at API and provider boundaries. |
| Database | PostgreSQL, SQL migrations (or Prisma if it materially speeds safe schema work) | Transactions, JSONB, full-text search, and durable queue option. Pick one migration/data-access approach on day one. |
| Queue | PostgreSQL `jobs` table with leases | Reduces setup for deadline; queue interface allows BullMQ/Redis later. |
| Files | S3-compatible private object storage; local adapter for dev | Handles large originals without storing binary data in Postgres. |
| PDF | Node PDF text adapter plus renderer/OCR adapter | Native text first; OCR only when needed. Confirm selected libraries support deployment environment and licensing. |
| Spreadsheet | ExcelJS or SheetJS adapter, CSV parser | Sheet/cell provenance; select based on XLS support and license constraints. |
| OCR/LLM | Provider interfaces with configured real provider and mock | Avoid provider lock-in; never make credentials necessary for basic local tests. |
| Search | PostgreSQL FTS and indexed filters | Sufficient for first release; add pgvector only after semantic-search evaluation. |
| Tests | Vitest + API/integration harness | Fast unit and fixture-driven checks; avoid requiring paid AI calls. |

Provider/library versions must be selected and pinned during implementation; confirm current maintenance, runtime compatibility, and licensing before adding dependencies.

### Initial implementation choices made

- SQL migrations and the `pg` driver are used instead of an ORM so the queue claiming transaction and PostgreSQL-specific search/schema behavior stay explicit.
- Local storage is used for development; the adapter boundary is in `src/lib/storage.ts`.
- `pdfjs-dist`, `@napi-rs/canvas`, `sharp`, `tesseract.js`, `xlsx`, and `csv-parse` provide the first parser adapters. Scanned PDFs are rendered page-by-page and OCRed; TIFF is normalized before OCR. Both paths need fixture validation on the target OS.
- The initial extraction implementation is a deterministic labeled-field baseline (`mock` provider), not an LLM-backed extractor. Its records remain review-required when required values are missing.
- The UI and API currently use a seeded local tenant without authentication. This is development-only and must be replaced before network deployment.

## Work sequencing and dependency rules

1. Agree on data/API contracts before UI and provider code depend on them.
2. Keep ingestion independent from parsing so upload returns promptly.
3. Persist text and checkpoints before invoking extraction, allowing OCR/extraction retries without losing work.
4. Treat provider output as untrusted and pass it through schema validation and deterministic rules.
5. Make corrections immutable revisions; do not overwrite extraction history.
6. Use synthetic or properly licensed/redacted documents in the repository. Never check in real customer documents, API keys, or personally identifiable data.

## Risk register and mitigations

| Risk | Effect | Mitigation |
|---|---|---|
| 1,000-page PDFs exceed request/worker time | stalls or repeated work | asynchronous jobs, bounded page chunks, checkpoints, leases, configurable limits, separate OCR concurrency. |
| OCR quality varies widely | missed/wrong invoice values | page-level confidence/evidence, confidence-triggered review, representative low-quality fixtures, report metrics by class. |
| XLS legacy support differs across libraries | some inputs fail | validate actual `.xls` fixtures early; isolate adapter; report unsupported edge cases clearly. |
| LLM hallucination or malformed JSON | incorrect records | strict schema, null policy, evidence requirement, provenance, deterministic validation, mock tests, review queue. |
| Duplicate logic causes false positives | incorrect merges | only surface candidate findings; never auto-merge; document normalized key and allow reviewer disposition. |
| Five-day scope is too broad | incomplete integration | preserve vertical-slice order; prioritize formats and representative failures; record deferred work in README. |
| Provider cost/credentials unavailable | blocked demo/evaluation | deterministic local mock and synthetic fixtures; label mock results clearly; evaluate real provider only when configured. |
| Sensitive document leakage | privacy/security incident | private storage, tenant checks, no raw-content logs, short-lived URLs, retention/delete procedure. |

## Definition of done

- A clean clone can be configured and started from documented commands.
- Supported formats enter the same lifecycle and expose useful per-document status and errors.
- Worker restart, duplicate job delivery, retries, and invalid input do not corrupt the result history.
- All extracted fields are nullable, typed, versioned, and traceable to source evidence when available.
- Validation findings and manual edits are auditable and tenant-scoped.
- Search supports keyword and common invoice filters with pagination.
- Tests cover success and failure behavior without external provider calls.
- Evaluation report includes actual measured results from the documented labeled run; no invented metric claims.
- README links architecture, schema, setup, testing, evaluation, prompt disclosure, and walkthrough artifact/status.

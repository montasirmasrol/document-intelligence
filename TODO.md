# LedgerLens — Document Intelligence System: Final Status & Submission Checklist

> **Last Verified:** `2026-12-15` on Node.js `v22.13.0`  
> **Automated Suite Status:**
> - `npm test` (`vitest run`): **PASS — 9/9 test suites, 35/35 tests**
> - `npm run typecheck` (`tsc --noEmit`): **PASS — 0 errors**
> - `npm run lint` (`eslint .`): **PASS — 0 errors**
> - `npm run build` (`next build --webpack`): **PASS — 13 routes compiled**
> - `npm run eval` (`tsx scripts/evaluate.ts`): **PASS — 100% field accuracy (71/71), 100% line-item recall, 100% validation & PDF–Excel cross-verification precision/recall, 100% corrupt/spoofed file catch rate**

---

## 1. Assignment Requirements — Completed & Verified (`[x]`)

### Task 1 — Document Processing
- [x] Multi-file batch ingestion for `PDF` (digital & scanned), `JPG`/`JPEG`, `PNG`, single/multi-page `TIFF`, `XLSX`, `XLS`, and `CSV` with magic-byte verification (`src/lib/documents/detect.ts`).
- [x] Digital PDF multi-line layout preservation (`hasEOL` + vertical baseline shift detection) and ~1,000-page checkpointed processing with upfront `progress_total`, pre-`getPage` skip resume, 60s worker lease heartbeats, and head + high-signal + tail page windowing (`src/lib/documents/parse.ts`, `worker/index.ts`).
- [x] Scanned PDF and image OCR pipeline with `sharp` preprocessing (auto-rotate, grayscale, histogram normalization, sharpening, low-DPI upscaling) + `tesseract.js` (`OCR_LANG_PATH` / `OCR_CACHE_PATH` offline support).
- [x] Multi-sheet Excel (`.xlsx`/`.xls`) and `.csv` parsing with `.xlsx` ZIP decompression-bomb inspection (`inspectXlsxZipSafety`), sheet/row caps, and categorized failure codes (`CORRUPT_DOCUMENT`, `ENCRYPTED_DOCUMENT`, `ARCHIVE_BOMB_DETECTED`, `PAGE_LIMIT_EXCEEDED`, `ROW_LIMIT_EXCEEDED`, `EMPTY_DOCUMENT`).

### Task 2 — AI Information Extraction
- [x] Swappable `ExtractionProvider` (`src/lib/extraction/index.ts`) supporting **OpenAI** (`gpt-4o-mini` / `gpt-4o` / reasoning models), **Google Gemini** (`gemini-2.5-flash`), `auto`, and an upgraded deterministic `mock` extractor—plus secret-redaction protection if an API key is ever mistakenly placed in `LLM_PROVIDER`.
- [x] Structured JSON extraction of `invoiceNumber`, `invoiceDate` (`YYYY-MM-DD`), `supplierName`, `customerName`, `subtotal`, `taxAmount`, `totalAmount`, `currency`, `overallConfidence`, `fieldEvidence`, and ordered **`lineItems`** with strict Zod validation (`llmInvoiceOutputSchema`) and `null`-on-uncertainty anti-hallucination prompts (`src/lib/extraction/prompts.ts`, `src/lib/extraction/llm.ts`).

### Task 3 — Data Validation & `PDF–PDF` / `PDF–Excel` Cross-Verification
- [x] Deterministic validation rules (`src/lib/validation/invoice.ts`) covering missing required fields, negative/overflow amounts, `subtotal + tax != total`, `subtotal != sum(lineItems)`, `quantity * unitPrice != amount`, invalid/inconsistent currency codes, implausible dates, empty extracted text, and low OCR confidence (`< 45%`).
- [x] Automatic **`PDF ↔ Excel/CSV`** (including multi-row AP control ledgers stored in `document_ledger_rows`) and **`PDF ↔ PDF`** cross-document verification (`src/lib/validation/cross-verify.ts`), bidirectional revision cleanup, and `cross_verifications` discrepancy tracking.

### Task 4 — Backend REST API & Background Queue
- [x] Asynchronous PostgreSQL lease queue (`FOR UPDATE SKIP LOCKED`, exponential backoff with jitter, graceful `SIGINT`/`SIGTERM` shutdown) and single-command local launcher (`npm run dev:all`).
- [x] Full REST API surface (`/api/health`, `/api/ready`, `GET/POST /api/v1/documents` with atomic batch rollback & `Idempotency-Key`, `GET /api/v1/documents/[id]`, `/status`, `/pages`, `/attempts`, `/file`, `POST /reprocess`, `PATCH /result` with immutable header + line-item revisions, `POST /findings/[findingId]/resolve`, and `GET /api/v1/search`) hardened with UUID checks, `ILIKE` wildcard escaping, `X-Request-Id` error envelopes, cloud-Postgres idle pool error handling (`src/lib/db.ts`), and `AUTH_MODE=dev|token` RBAC (`src/lib/auth.ts`).

### Task 5 — Database & Keyword + Semantic Search
- [x] Versioned SQL migrations `001`–`004` (`tenants`, `users`, `documents`, `document_pages` with GIN `tsvector`, `extraction_results`, `line_items`, `validation_findings`, `processing_attempts`, `jobs`, `corrections`, `audit_events`, `upload_idempotency`, `document_ledger_rows`, `cross_verifications`, `document_embeddings`).
- [x] Hybrid keyword (`tsvector` + attribute filters) and semantic vector similarity search (`vector_dot_product` over `real[]` vectors) supporting OpenAI (`text-embedding-3-small`), Gemini (`text-embedding-004`), and zero-key 256-dim local financial concept embeddings (`src/lib/search/embeddings.ts`).

### Task 6 — Frontend Workspace
- [x] Interactive Next.js 16 dashboard (`src/app/page.tsx`) featuring drag-and-drop multi-file upload, live page progress bars, `Table filter` / `Hybrid` / `Semantic` / `Keyword` search modes, all 6 filter controls, header + line-item editor with audit `reason`, `PDF–Excel` / `PDF–PDF` cross-verification cards, inline finding `Resolve` & `Dismiss` controls, original file preview, paginated extracted text, and processing attempt history.

### Task 7 & Deliverables 1–9 — Testing, Evaluation & Documentation
- [x] **Deliverable 1 (Git Repo):** Initialized `.git` with clean `.gitignore` (excluding `.env`, `data/`, `node_modules/`, `.next/`, `*.traineddata*`).
- [x] **Deliverable 2 (README):** Complete setup, OpenAI/Gemini configuration, and command reference in [`README.md`](README.md).
- [x] **Deliverable 3 (Architecture & Schema):** Updated component diagram, lifecycle, and table reference in [`docs/architecture.md`](docs/architecture.md).
- [x] **Deliverables 4 & 5 (Working App & Pipelines):** Verified via database smoke tests, OCR tests, and full production Next.js build.
- [x] **Deliverable 6 (Automated Tests):** 9 Vitest test files (**35 passing tests**) covering magic-byte detection, multi-line/1,000-page PDFs, corrupt/bomb failures, Excel/CSV & line items, OpenAI/Gemini schema & secret redaction, `PDF–PDF`/`PDF–Excel` cross-verification, semantic vector search, and API/RBAC routes.
- [x] **Deliverable 7 (Measured Evaluation Report):** Labeled benchmark runner (`npm run eval`) and measured accuracy/latency/success report in [`docs/evaluation-report.md`](docs/evaluation-report.md).
- [x] **Deliverable 8 (Walkthrough Script):** Step-by-step recording script in [`docs/walkthrough.md`](docs/walkthrough.md).
- [x] **Deliverable 9 (AI Prompts & Disclosure):** Exact `invoice-v2` system/user prompts and development disclosure in [`docs/ai-and-disclosure.md`](docs/ai-and-disclosure.md).

---

## 2. What You Should Do Next (Final User Checklist)

- [ ] **1. Double-check `.env` variable placement (Important):**
  - Make sure `LLM_PROVIDER` is set to the provider name (`LLM_PROVIDER=openai`), **never** the `sk-...` key itself, and that your fresh/rotated secret key is in `OPENAI_API_KEY=sk-proj-...` (with `EMBEDDING_PROVIDER=openai` if you want OpenAI embeddings).
  - *If any old OpenAI key was previously placed in `LLM_PROVIDER` and printed in a terminal log, ensure that old key is revoked at https://platform.openai.com/api-keys.*
- [ ] **2. Run a quick live smoke test with OpenAI enabled:**
  - Start both the Next.js server and background worker together:
    ```bash
    npm run dev:all
    ```
  - Open `http://localhost:3000`, upload a sample PDF/image/Excel invoice, and confirm the review drawer displays `Provider: openai` alongside extracted fields and line items.
- [ ] **3. Record your 4-minute application walkthrough (`Deliverable 8`):**
  - Follow the 5-scene checklist in [`docs/walkthrough.md`](docs/walkthrough.md) to capture your video demonstration.
- [ ] **4. Commit final changes to Git before submission:**
  ```bash
  git status
  git add -A
  git commit -m "Finalize evaluation report, secret-redaction guard, and submission checklist"
  ```

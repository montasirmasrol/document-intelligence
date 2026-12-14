# Recorded Walkthrough Guide (Deliverable 8)

Use this 4–5 minute script to record a clear end-to-end demonstration covering every requirement in the assignment specification.

---

## Pre-Recording Setup (1 minute before recording)

1. Ensure `.env` has a valid PostgreSQL 15/16+ `DATABASE_URL` (and optionally `GEMINI_API_KEY` or `OPENAI_API_KEY` with `LLM_PROVIDER=auto`).
2. Apply all database migrations (`001`–`004`):
   ```bash
   npm run db:migrate
   ```
3. Start the Next.js web application and REST API in Terminal 1:
   ```bash
   npm run dev
   ```
4. Start the background processing worker in Terminal 2:
   ```bash
   npm run worker
   ```
5. Open `http://localhost:3000` and `http://localhost:3000/api/ready`.

---

## Suggested 5-Scene Recording Flow

### Scene 1 — Architecture, Health & Multi-Format Batch Upload (60s)
1. Show `/api/health` and `/api/ready` returning `{ "ready": true }`.
2. In the **LedgerLens** dashboard, drag-and-drop a batch containing:
   - A multi-page digital PDF invoice (e.g., `INV-2026-101`, Total `$1,320.00`).
   - A scanned invoice/receipt image (`PNG`/`JPG`/`TIFF`).
   - An Excel AP control ledger (`.xlsx`) or `.csv` containing matching and mismatched rows for `INV-2026-101`.
3. Point out the `202 Accepted` toast with Batch ID, live status transition (`queued` → `processing`), and the **live page progress bar (`X / Y pages`)** while Terminal 2 logs worker lease claims and checkpoints.

### Scene 2 — Inspection, Line Items & `PDF ↔ Excel` / `PDF ↔ PDF` Cross-Verification (75s)
1. Click the processed PDF invoice row to expand the **Review Drawer**.
2. Show the extracted header fields (`Invoice #`, `YYYY-MM-DD` date, `Supplier`, `Customer`, `Subtotal`, `Tax`, `Total`, `Currency`), provider/confidence badge, **Line Items table**, and **View source** original file preview.
3. Highlight the **Cross-Document Verification** section showing the automatic `PDF–EXCEL` comparison against the uploaded `.xlsx` ledger (either `VERIFIED` or flagging `cross_pdf_excel_mismatch` with exact expected vs observed totals and the **Open counterpart** jump button).

### Scene 3 — Validation Findings, Manual Corrections & Immutable Audit Revisions (60s)
1. Inspect an invoice flagged `needs_review` (e.g., `total_mismatch` or `missing_required_field`).
2. Edit a field or add/update a **Line Item**, enter a **Correction reason** (e.g., *"Verified tax line against scanned original"*), and click **Save corrections**.
3. Show the revision counter increment (`Revision #2`), recalculated validation findings, and demonstrate **inline finding Resolve / Dismiss** with an audit reason transitioning the document to `completed`.
4. Switch the right-hand pane between **Extracted text** (paginated pages) and **Processing history** (`Attempt #1`, duration ms, pages processed) and demonstrate **Reprocess**.

### Scene 4 — Keyword Filtering & Semantic Vector Search (45s)
1. Use the filter bar (`Status`, `Severity`, `Supplier`, `Invoice #`, `Date range`) to narrow the table.
2. Switch the search dropdown to **Semantic vector search** or **Hybrid search (FTS + Semantic)** and search a conceptual phrase that does not share exact words with the invoice (e.g., `"cloud server hosting infrastructure"` to locate an `"EC2 Kubernetes nodes"` invoice).
3. Show the ranked semantic match score, matched snippet, and one-click **Inspect** jump.

### Scene 5 — Automated Tests & Measured Evaluation Report (30s)
1. In a terminal, run:
   ```bash
   npm test
   npm run eval
   ```
2. Open [`docs/evaluation-report.md`](./evaluation-report.md) to show the actual measured field accuracy, monetary MAE, line-item recall, validation precision/recall, p50/p95 processing latency, and corrupt-file rejection rate.

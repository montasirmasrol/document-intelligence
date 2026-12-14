# Evaluation Report — LedgerLens Document Intelligence

> **Generated automatically from measured benchmark run (`npm run eval`)**
> - **Timestamp:** `2026-12-14T19:41:31.837Z`
> - **Runtime Environment:** Node.js `v22.13.0` on `win32-x64`
> - **Active Extraction Provider:** `mock (deterministic-v2)`
> - **Ground-Truth Manifest:** [`eval/ground-truth.json`](../eval/ground-truth.json) · **Raw Results:** [`eval/latest-results.json`](../eval/latest-results.json)

---

## 1. Dataset Composition

The evaluation corpus comprises **12 labeled documents** (9 valid business documents including a **250-page consolidated PDF statement**, multi-column `.xlsx`, legacy `.xls`, horizontal & key-value `.csv` files, and a `PDF ↔ Excel` financial discrepancy pair, plus 3 corrupted/spoofed negative fixtures).

## 2. Headline Measured Metrics

| Metric | Measured Result |
|---|---|
| **Overall Field Exact/Normalized Accuracy** | **100.00%** (71/71 fields) |
| **Monetary Mean Absolute Error (MAE)** | **0.0000** |
| **Line-Item Extraction Recall** | **100.00%** (9/9 items) |
| **Validation & Cross-Verification Precision** | **100.00%** |
| **Validation & Cross-Verification Recall** | **100.00%** |
| **Valid Document Success Rate** | **100.00%** (9/9) |
| **Unexpected Document Failure Rate** | **0.00%** (0/9) |
| **Corrupt / Spoofed Input Catch Rate** | **100.00%** (3/3) |
| **Processing Latency — Mean / p50 / p95** | **168.10 ms** / **7.09 ms** / **1739.63 ms** |

## 3. Per-Field Accuracy Breakdown

| Field | Matched / Total | Accuracy |
|---|---|---|
| `invoiceNumber` | 9 / 9 | 100.0% |
| `invoiceDate` | 9 / 9 | 100.0% |
| `supplierName` | 9 / 9 | 100.0% |
| `customerName` | 8 / 8 | 100.0% |
| `currency` | 9 / 9 | 100.0% |
| `subtotal` | 9 / 9 | 100.0% |
| `taxAmount` | 9 / 9 | 100.0% |
| `totalAmount` | 9 / 9 | 100.0% |

## 4. Per-Document Execution Log

| Document | Category | Pages / Sheets | Outcome | Latency |
|---|---|---|---|---|
| `cloud-invoice-101.pdf` | `digital_pdf` | 1 | `completed` | 1739.63 ms |
| `bad-math-invoice-102.pdf` | `digital_pdf` | 1 | `needs_review` | 12.22 ms |
| `incomplete-receipt-103.pdf` | `digital_pdf` | 1 | `needs_review` | 8.55 ms |
| `carrier-250page-statement.pdf` | `multipage_pdf` | 250 | `completed` | 204.79 ms |
| `industrial-parts-201.xlsx` | `xlsx_invoice` | 1 | `completed` | 24.9 ms |
| `ap-control-schedule-101.xlsx` | `xlsx_invoice` | 1 | `needs_review` | 4.47 ms |
| `legacy-freight-301.xls` | `xls_legacy` | 1 | `completed` | 7.91 ms |
| `saas-renewal-401.csv` | `csv_horizontal` | 1 | `completed` | 5.22 ms |
| `legal-retainer-402.csv` | `csv_keyvalue` | 1 | `completed` | 1.93 ms |
| `corrupted-stream.pdf` | `corrupt_negative` | — | `REJECTED (CORRUPT_DOCUMENT)` | 7.09 ms |
| `spoofed-image.pdf` | `corrupt_negative` | — | `REJECTED (UNSUPPORTED_TYPE)` | 0.11 ms |
| `blank-upload.csv` | `corrupt_negative` | — | `REJECTED (EMPTY_DOCUMENT)` | 0.35 ms |

## 5. Known Boundaries & Provider Notes

- **Deterministic Baseline vs Neural LLM Provider:** This benchmark ran with `mock (deterministic-v2)` so that CI and offline reviewers can reproduce exact metrics without paid external API calls. When `LLM_PROVIDER=gemini` or `LLM_PROVIDER=openai` is enabled with an API key, re-run `npm run eval` to measure neural extraction accuracy and network latency on unstructured layouts.
- **Scanned Image / PDF OCR Note:** Image and scanned-PDF OCR uses `sharp` preprocessing (auto-rotate, grayscale, contrast normalization, sharpening, low-DPI upscaling) + `tesseract.js`. Offline environments should set `OCR_LANG_PATH` to a local `eng.traineddata` directory so Tesseract does not require first-run CDN downloads.

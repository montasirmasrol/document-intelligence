import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import * as XLSX from "xlsx";
import { detectType } from "@/lib/documents/detect";
import { parseDocument } from "@/lib/documents/parse";
import { getExtractionProvider } from "@/lib/extraction";
import { validateInvoice } from "@/lib/validation/invoice";
import { compareInvoiceRecords } from "@/lib/validation/cross-verify";
import type { Invoice } from "@/lib/documents/types";

type LabeledSample = {
  id: string;
  filename: string;
  category:
    | "digital_pdf"
    | "multipage_pdf"
    | "xlsx_invoice"
    | "xls_legacy"
    | "csv_horizontal"
    | "csv_keyvalue"
    | "corrupt_negative";
  data: Buffer;
  expectFailureCode?: string;
  expectedInvoice?: Partial<Invoice> & { lineItemCount?: number };
  expectedFindingCodes?: string[];
  crossVerifyAgainstId?: string;
};

function createSyntheticPdf(pageLines: string[][]): Buffer {
  const objects: string[] = [];
  const pageObjIds: number[] = [];
  let nextId = 4;
  const pageEntries: { pageId: number; contentId: number; stream: string }[] = [];

  for (let p = 0; p < pageLines.length; p++) {
    const pageId = nextId++;
    const contentId = nextId++;
    pageObjIds.push(pageId);
    const cmds = ["BT /F1 11 Tf"];
    let y = 748;
    for (const line of pageLines[p]) {
      const esc = line.replace(/([()\\])/g, "\\$1");
      cmds.push(`1 0 0 1 36 ${y} Tm (${esc}) Tj`);
      y -= 17;
    }
    cmds.push("ET");
    pageEntries.push({ pageId, contentId, stream: cmds.join("\n") });
  }

  objects.push("1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj");
  objects.push(
    `2 0 obj << /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageLines.length} >> endobj`
  );
  objects.push("3 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj");

  for (const entry of pageEntries) {
    objects.push(
      `${entry.pageId} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${entry.contentId} 0 R >> endobj`
    );
    objects.push(
      `${entry.contentId} 0 obj << /Length ${Buffer.byteLength(entry.stream, "utf8")} >> stream\n${entry.stream}\nendstream endobj`
    );
  }

  let body = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, "utf8"));
    body += obj + "\n";
  }
  const xrefStart = Buffer.byteLength(body, "utf8");
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets.slice(1)) {
    body += `${String(off).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`;
  return Buffer.from(body, "utf8");
}

function buildWorkbookBuffer(
  sheets: { name: string; rows: (string | number)[][] }[],
  bookType: "xlsx" | "biff8" = "xlsx"
): Buffer {
  const wb = XLSX.utils.book_new();
  for (const s of sheets) {
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(s.rows), s.name);
  }
  return XLSX.write(wb, { type: "buffer", bookType }) as Buffer;
}

function buildLabeledCorpus(): LabeledSample[] {
  const large250Pages: string[][] = Array.from({ length: 250 }, (_, idx) => {
    if (idx === 0) {
      return [
        "Invoice Number: INV-LARGE-250",
        "Invoice Date: 2026-05-01",
        "Supplier: Enterprise Carrier Grid",
        "Customer: Global Retail Group",
      ];
    }
    if (idx === 249) {
      return [
        "Consolidated Billing Summary - Page 250",
        "1. Regional Fiber Trunks   10 x 1200.00 = 12000.00",
        "2. Redundant MPLS Links     5 x 1600.00 = 8000.00",
        "Subtotal: USD 20000.00",
        "Tax: USD 2000.00",
        "Total: USD 22000.00",
      ];
    }
    return [`Usage detail page ${idx + 1} - circuit telemetry active`];
  });

  return [
    {
      id: "pdf-clean-1",
      filename: "cloud-invoice-101.pdf",
      category: "digital_pdf",
      data: createSyntheticPdf([
        [
          "Invoice No: INV-2026-101",
          "Invoice Date: 2026-03-12",
          "Supplier: Nimbus Cloud Corp",
          "Customer: Sterling Fintech",
          "1. Production Kubernetes Nodes   4 x 250.00 = 1000.00",
          "2. Block Storage Snapshots       2 x 100.00 = 200.00",
          "Subtotal: USD 1200.00",
          "Tax: USD 120.00",
          "Total: USD 1320.00",
        ],
      ]),
      expectedInvoice: {
        invoiceNumber: "INV-2026-101",
        invoiceDate: "2026-03-12",
        supplierName: "Nimbus Cloud Corp",
        customerName: "Sterling Fintech",
        subtotal: 1200,
        taxAmount: 120,
        totalAmount: 1320,
        currency: "USD",
        lineItemCount: 2,
      },
      expectedFindingCodes: [],
    },
    {
      id: "pdf-tax-mismatch-2",
      filename: "bad-math-invoice-102.pdf",
      category: "digital_pdf",
      data: createSyntheticPdf([
        [
          "Invoice Number: INV-2026-102",
          "Invoice Date: 2026-03-14",
          "Supplier: Apex Office Supplies",
          "Customer: Sterling Fintech",
          "1. Standing Desks   3 x 300.00 = 900.00",
          "Subtotal: USD 900.00",
          "Tax: USD 90.00",
          "Total: USD 1050.00", // intentional +60 overcharge!
        ],
      ]),
      expectedInvoice: {
        invoiceNumber: "INV-2026-102",
        invoiceDate: "2026-03-14",
        supplierName: "Apex Office Supplies",
        customerName: "Sterling Fintech",
        subtotal: 900,
        taxAmount: 90,
        totalAmount: 1050,
        currency: "USD",
        lineItemCount: 1,
      },
      expectedFindingCodes: ["total_mismatch"],
    },
    {
      id: "pdf-missing-fields-3",
      filename: "incomplete-receipt-103.pdf",
      category: "digital_pdf",
      data: createSyntheticPdf([
        [
          "Receipt #: RCPT-883",
          "Supplier: Downtown Catering",
          "Total: USD 185.50",
        ],
      ]),
      expectedInvoice: {
        invoiceNumber: "RCPT-883",
        invoiceDate: null,
        supplierName: "Downtown Catering",
        customerName: null,
        subtotal: null,
        taxAmount: null,
        totalAmount: 185.5,
        currency: "USD",
        lineItemCount: 0,
      },
      expectedFindingCodes: ["missing_required_field"],
    },
    {
      id: "pdf-250pages-4",
      filename: "carrier-250page-statement.pdf",
      category: "multipage_pdf",
      data: createSyntheticPdf(large250Pages),
      expectedInvoice: {
        invoiceNumber: "INV-LARGE-250",
        invoiceDate: "2026-05-01",
        supplierName: "Enterprise Carrier Grid",
        customerName: "Global Retail Group",
        subtotal: 20000,
        taxAmount: 2000,
        totalAmount: 22000,
        currency: "USD",
        lineItemCount: 2,
      },
      expectedFindingCodes: [],
    },
    {
      id: "xlsx-multicol-5",
      filename: "industrial-parts-201.xlsx",
      category: "xlsx_invoice",
      data: buildWorkbookBuffer([
        {
          name: "Invoice",
          rows: [
            ["Supplier", "Precision Dynamics", "", "Invoice Number", "INV-2026-201"],
            ["Customer", "Sterling Fintech", "", "Invoice Date", "2026-04-02"],
            ["", "", "", "Currency", "EUR"],
            ["Description", "Qty", "Unit Price", "Amount"],
            ["Server Rack Rails", 5, 80, 400],
            ["PDU Power Strips", 3, 120, 360],
            ["", "", "Subtotal", 760],
            ["", "", "Tax", 76],
            ["", "", "Total", 836],
          ],
        },
      ]),
      expectedInvoice: {
        invoiceNumber: "INV-2026-201",
        invoiceDate: "2026-04-02",
        supplierName: "Precision Dynamics",
        customerName: "Sterling Fintech",
        subtotal: 760,
        taxAmount: 76,
        totalAmount: 836,
        currency: "EUR",
        lineItemCount: 2,
      },
      expectedFindingCodes: [],
    },
    {
      id: "xlsx-cross-mismatch-6",
      filename: "ap-control-schedule-101.xlsx",
      category: "xlsx_invoice",
      data: buildWorkbookBuffer([
        {
          name: "Control",
          rows: [
            ["Invoice Number", "Invoice Date", "Supplier", "Subtotal", "Tax", "Total", "Currency"],
            ["INV-2026-101", "2026-03-12", "Nimbus Cloud Corp", 1160, 120, 1280, "USD"], // internally consistent (1160+120=1280), but differs from PDF 1320!
          ],
        },
      ]),
      expectedInvoice: {
        invoiceNumber: "INV-2026-101",
        invoiceDate: "2026-03-12",
        supplierName: "Nimbus Cloud Corp",
        subtotal: 1160,
        taxAmount: 120,
        totalAmount: 1280,
        currency: "USD",
      },
      crossVerifyAgainstId: "pdf-clean-1",
      expectedFindingCodes: ["cross_pdf_excel_mismatch"],
    },
    {
      id: "xls-legacy-7",
      filename: "legacy-freight-301.xls",
      category: "xls_legacy",
      data: buildWorkbookBuffer(
        [
          {
            name: "Sheet1",
            rows: [
              ["Invoice Number", "INV-2026-301"],
              ["Invoice Date", "2026-04-18"],
              ["Supplier", "Pacific Freight Lines"],
              ["Customer", "Sterling Fintech"],
              ["Subtotal", "640.00"],
              ["Tax", "32.00"],
              ["Total", "672.00"],
              ["Currency", "USD"],
            ],
          },
        ],
        "biff8"
      ),
      expectedInvoice: {
        invoiceNumber: "INV-2026-301",
        invoiceDate: "2026-04-18",
        supplierName: "Pacific Freight Lines",
        customerName: "Sterling Fintech",
        subtotal: 640,
        taxAmount: 32,
        totalAmount: 672,
        currency: "USD",
      },
      expectedFindingCodes: [],
    },
    {
      id: "csv-horizontal-8",
      filename: "saas-renewal-401.csv",
      category: "csv_horizontal",
      data: Buffer.from(
        "Invoice Number,Invoice Date,Supplier,Customer,Subtotal,Tax,Total,Currency\n" +
          "INV-2026-401,2026-05-10,ObservabilityCloud Inc,Sterling Fintech,1500.00,150.00,1650.00,USD\n"
      ),
      expectedInvoice: {
        invoiceNumber: "INV-2026-401",
        invoiceDate: "2026-05-10",
        supplierName: "ObservabilityCloud Inc",
        customerName: "Sterling Fintech",
        subtotal: 1500,
        taxAmount: 150,
        totalAmount: 1650,
        currency: "USD",
      },
      expectedFindingCodes: [],
    },
    {
      id: "csv-keyvalue-9",
      filename: "legal-retainer-402.csv",
      category: "csv_keyvalue",
      data: Buffer.from(
        "Invoice Number,INV-2026-402\n" +
          "Invoice Date,2026-05-11\n" +
          "Supplier,whitman & Cole LLP\n" +
          "Customer,Sterling Fintech\n" +
          "Description,Qty,Unit Price,Amount\n" +
          "Regulatory Advisory Hours,10,320.00,3200.00\n" +
          "Contract Review,5,280.00,1400.00\n" +
          "Subtotal,4600.00\n" +
          "Tax,0.00\n" +
          "Total,4600.00\n" +
          "Currency,USD\n"
      ),
      expectedInvoice: {
        invoiceNumber: "INV-2026-402",
        invoiceDate: "2026-05-11",
        supplierName: "whitman & Cole LLP",
        customerName: "Sterling Fintech",
        subtotal: 4600,
        taxAmount: 0,
        totalAmount: 4600,
        currency: "USD",
        lineItemCount: 2,
      },
      expectedFindingCodes: [],
    },
    {
      id: "corrupt-pdf-10",
      filename: "corrupted-stream.pdf",
      category: "corrupt_negative",
      data: Buffer.from("%PDF-1.7\n1 0 obj << broken xref stream"),
      expectFailureCode: "CORRUPT_DOCUMENT",
    },
    {
      id: "spoofed-ext-11",
      filename: "spoofed-image.pdf",
      category: "corrupt_negative",
      data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0]),
      expectFailureCode: "UNSUPPORTED_TYPE",
    },
    {
      id: "empty-csv-12",
      filename: "blank-upload.csv",
      category: "corrupt_negative",
      data: Buffer.from("   \n\t\n"),
      expectFailureCode: "EMPTY_DOCUMENT",
    },
  ];
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

async function main() {
  const samples = buildLabeledCorpus();
  const provider = getExtractionProvider();

  const processedById = new Map<
    string,
    { sample: LabeledSample; mime: string; invoice: Invoice }
  >();

  let fieldChecks = 0;
  let fieldMatches = 0;
  const perFieldStats: Record<string, { correct: number; total: number }> = {};
  const amountErrors: number[] = [];
  let lineItemExpectedTotal = 0;
  let lineItemMatchedTotal = 0;

  let expectedValidDocs = 0;
  let succeededValidDocs = 0;
  let expectedNegativeDocs = 0;
  let caughtNegativeDocs = 0;
  let unexpectedFailures = 0;

  let validationTruePos = 0;
  let validationFalsePos = 0;
  let validationFalseNeg = 0;

  const durationsMs: number[] = [];
  const perDocReport: Record<string, unknown>[] = [];

  for (const sample of samples) {
    const t0 = performance.now();
    if (sample.expectFailureCode) {
      expectedNegativeDocs++;
    } else {
      expectedValidDocs++;
    }

    try {
      let detected;
      try {
        detected = detectType(sample.filename, sample.data);
      } catch (err) {
        throw Object.assign(err instanceof Error ? err : new Error(String(err)), {
          code: "UNSUPPORTED_TYPE",
        });
      }

      const pages: { number: number; text: string }[] = [];
      for await (const seg of parseDocument(detected.type, sample.data)) {
        pages.push({ number: seg.number, text: seg.text });
      }
      const combinedText = pages.map((p) => p.text).join("\n");
      const invoice = await provider.extract(combinedText);
      const findings = validateInvoice(invoice, pages);

      if (sample.crossVerifyAgainstId && processedById.has(sample.crossVerifyAgainstId)) {
        const ref = processedById.get(sample.crossVerifyAgainstId)!;
        const cross = compareInvoiceRecords(
          {
            documentId: sample.id,
            filename: sample.filename,
            mime: detected.mime,
            invoiceNumber: invoice.invoiceNumber ?? "",
            invoiceDate: invoice.invoiceDate,
            supplierName: invoice.supplierName,
            subtotal: invoice.subtotal,
            taxAmount: invoice.taxAmount,
            totalAmount: invoice.totalAmount,
            currency: invoice.currency,
          },
          {
            documentId: ref.sample.id,
            filename: ref.sample.filename,
            mime: ref.mime,
            invoiceNumber: ref.invoice.invoiceNumber ?? "",
            invoiceDate: ref.invoice.invoiceDate,
            supplierName: ref.invoice.supplierName,
            subtotal: ref.invoice.subtotal,
            taxAmount: ref.invoice.taxAmount,
            totalAmount: ref.invoice.totalAmount,
            currency: ref.invoice.currency,
          }
        );
        findings.push(...cross.findings);
      }

      const elapsed = Math.round((performance.now() - t0) * 100) / 100;
      durationsMs.push(elapsed);
      processedById.set(sample.id, { sample, mime: detected.mime, invoice });

      if (sample.expectFailureCode) {
        // Should have failed!
        perDocReport.push({
          id: sample.id,
          filename: sample.filename,
          category: sample.category,
          outcome: "UNEXPECTED_PASS",
          durationMs: elapsed,
        });
        continue;
      }

      succeededValidDocs++;

      // Evaluate field accuracy
      const exp = sample.expectedInvoice ?? {};
      const scalarFields = [
        "invoiceNumber",
        "invoiceDate",
        "supplierName",
        "customerName",
        "currency",
        "subtotal",
        "taxAmount",
        "totalAmount",
      ] as const;

      for (const f of scalarFields) {
        if (!(f in exp)) continue;
        perFieldStats[f] ??= { correct: 0, total: 0 };
        perFieldStats[f].total++;
        fieldChecks++;

        const expVal = exp[f];
        const obsVal = invoice[f];

        let matched = false;
        if (typeof expVal === "number" && typeof obsVal === "number") {
          const diff = Math.abs(expVal - obsVal);
          amountErrors.push(diff);
          matched = diff <= 0.01;
        } else if (typeof expVal === "string" && typeof obsVal === "string") {
          matched = expVal.trim().toLowerCase() === obsVal.trim().toLowerCase();
        } else {
          matched = (expVal ?? null) === (obsVal ?? null);
        }

        if (matched) {
          fieldMatches++;
          perFieldStats[f].correct++;
        }
      }

      if (typeof exp.lineItemCount === "number") {
        lineItemExpectedTotal += exp.lineItemCount;
        lineItemMatchedTotal += Math.min(exp.lineItemCount, invoice.lineItems.length);
      }

      // Evaluate validation precision/recall
      const expectedCodes = new Set(sample.expectedFindingCodes ?? []);
      const observedCodes = new Set(findings.map((f) => f.code));
      for (const code of observedCodes) {
        if (expectedCodes.has(code)) validationTruePos++;
        else validationFalsePos++;
      }
      for (const code of expectedCodes) {
        if (!observedCodes.has(code)) validationFalseNeg++;
      }

      perDocReport.push({
        id: sample.id,
        filename: sample.filename,
        category: sample.category,
        pages: pages.length,
        outcome: findings.length ? "needs_review" : "completed",
        durationMs: elapsed,
        extractedInvoiceNumber: invoice.invoiceNumber,
        extractedTotal: invoice.totalAmount,
        lineItemsExtracted: invoice.lineItems.length,
        findingCodes: Array.from(observedCodes),
      });
    } catch (error) {
      const elapsed = Math.round((performance.now() - t0) * 100) / 100;
      durationsMs.push(elapsed);
      const code = (error as { code?: string })?.code ?? "PROCESSING_FAILED";
      if (sample.expectFailureCode) {
        if (code === sample.expectFailureCode) caughtNegativeDocs++;
        perDocReport.push({
          id: sample.id,
          filename: sample.filename,
          category: sample.category,
          outcome: `REJECTED (${code})`,
          expectedFailureCode: sample.expectFailureCode,
          durationMs: elapsed,
        });
      } else {
        unexpectedFailures++;
        perDocReport.push({
          id: sample.id,
          filename: sample.filename,
          category: sample.category,
          outcome: `UNEXPECTED_FAILURE (${code})`,
          durationMs: elapsed,
        });
      }
    }
  }

  const sortedDurations = [...durationsMs].sort((a, b) => a - b);
  const meanMs =
    durationsMs.reduce((acc, x) => acc + x, 0) / Math.max(1, durationsMs.length);
  const p50Ms = percentile(sortedDurations, 50);
  const p95Ms = percentile(sortedDurations, 95);
  const fieldAccuracyPct = (fieldMatches / Math.max(1, fieldChecks)) * 100;
  const mae =
    amountErrors.reduce((a, b) => a + b, 0) / Math.max(1, amountErrors.length);
  const valPrecision =
    (validationTruePos / Math.max(1, validationTruePos + validationFalsePos)) * 100;
  const valRecall =
    (validationTruePos / Math.max(1, validationTruePos + validationFalseNeg)) * 100;
  const validSuccessRate = (succeededValidDocs / Math.max(1, expectedValidDocs)) * 100;
  const negativeCatchRate = (caughtNegativeDocs / Math.max(1, expectedNegativeDocs)) * 100;

  const evalDir = path.join(process.cwd(), "eval");
  await mkdir(evalDir, { recursive: true });

  const groundTruthManifest = samples.map((s) => ({
    id: s.id,
    filename: s.filename,
    category: s.category,
    sizeBytes: s.data.length,
    expectFailureCode: s.expectFailureCode ?? null,
    expectedInvoice: s.expectedInvoice ?? null,
    expectedFindingCodes: s.expectedFindingCodes ?? [],
    crossVerifyAgainstId: s.crossVerifyAgainstId ?? null,
  }));

  await writeFile(
    path.join(evalDir, "ground-truth.json"),
    JSON.stringify(groundTruthManifest, null, 2),
    "utf8"
  );

  const summary = {
    evaluatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${process.platform}-${process.arch}`,
    provider: `${provider.name}${provider.model ? ` (${provider.model})` : ""}`,
    datasetSize: samples.length,
    validDocuments: expectedValidDocs,
    negativeCorruptDocuments: expectedNegativeDocs,
    metrics: {
      overallFieldAccuracyPct: Math.round(fieldAccuracyPct * 100) / 100,
      numericMeanAbsoluteError: Math.round(mae * 10000) / 10000,
      lineItemRecallPct:
        Math.round((lineItemMatchedTotal / Math.max(1, lineItemExpectedTotal)) * 10000) / 100,
      validationPrecisionPct: Math.round(valPrecision * 100) / 100,
      validationRecallPct: Math.round(valRecall * 100) / 100,
      validDocumentSuccessRatePct: Math.round(validSuccessRate * 100) / 100,
      unexpectedFailureRatePct:
        Math.round((unexpectedFailures / Math.max(1, expectedValidDocs)) * 10000) / 100,
      corruptInputRejectionRatePct: Math.round(negativeCatchRate * 100) / 100,
      meanProcessingMs: Math.round(meanMs * 100) / 100,
      p50ProcessingMs: p50Ms,
      p95ProcessingMs: p95Ms,
    },
    perFieldAccuracy: perFieldStats,
    documents: perDocReport,
  };

  await writeFile(
    path.join(evalDir, "latest-results.json"),
    JSON.stringify(summary, null, 2),
    "utf8"
  );

  const perFieldRows = Object.entries(perFieldStats)
    .map(
      ([field, stat]) =>
        `| \`${field}\` | ${stat.correct} / ${stat.total} | ${((stat.correct / stat.total) * 100).toFixed(1)}% |`
    )
    .join("\n");

  const perDocRows = perDocReport
    .map(
      (d) =>
        `| \`${d.filename}\` | \`${d.category}\` | ${d.pages ?? "—"} | \`${d.outcome}\` | ${d.durationMs} ms |`
    )
    .join("\n");

  const reportMd = `# Evaluation Report — LedgerLens Document Intelligence

> **Generated automatically from measured benchmark run (\`npm run eval\`)**
> - **Timestamp:** \`${summary.evaluatedAt}\`
> - **Runtime Environment:** Node.js \`${summary.nodeVersion}\` on \`${summary.platform}\`
> - **Active Extraction Provider:** \`${summary.provider}\`
> - **Ground-Truth Manifest:** [\`eval/ground-truth.json\`](../eval/ground-truth.json) · **Raw Results:** [\`eval/latest-results.json\`](../eval/latest-results.json)

---

## 1. Dataset Composition

The evaluation corpus comprises **${samples.length} labeled documents** (${expectedValidDocs} valid business documents including a **250-page consolidated PDF statement**, multi-column \`.xlsx\`, legacy \`.xls\`, horizontal & key-value \`.csv\` files, and a \`PDF ↔ Excel\` financial discrepancy pair, plus ${expectedNegativeDocs} corrupted/spoofed negative fixtures).

## 2. Headline Measured Metrics

| Metric | Measured Result |
|---|---|
| **Overall Field Exact/Normalized Accuracy** | **${summary.metrics.overallFieldAccuracyPct.toFixed(2)}%** (${fieldMatches}/${fieldChecks} fields) |
| **Monetary Mean Absolute Error (MAE)** | **${summary.metrics.numericMeanAbsoluteError.toFixed(4)}** |
| **Line-Item Extraction Recall** | **${summary.metrics.lineItemRecallPct.toFixed(2)}%** (${lineItemMatchedTotal}/${lineItemExpectedTotal} items) |
| **Validation & Cross-Verification Precision** | **${summary.metrics.validationPrecisionPct.toFixed(2)}%** |
| **Validation & Cross-Verification Recall** | **${summary.metrics.validationRecallPct.toFixed(2)}%** |
| **Valid Document Success Rate** | **${summary.metrics.validDocumentSuccessRatePct.toFixed(2)}%** (${succeededValidDocs}/${expectedValidDocs}) |
| **Unexpected Document Failure Rate** | **${summary.metrics.unexpectedFailureRatePct.toFixed(2)}%** (${unexpectedFailures}/${expectedValidDocs}) |
| **Corrupt / Spoofed Input Catch Rate** | **${summary.metrics.corruptInputRejectionRatePct.toFixed(2)}%** (${caughtNegativeDocs}/${expectedNegativeDocs}) |
| **Processing Latency — Mean / p50 / p95** | **${summary.metrics.meanProcessingMs.toFixed(2)} ms** / **${p50Ms.toFixed(2)} ms** / **${p95Ms.toFixed(2)} ms** |

## 3. Per-Field Accuracy Breakdown

| Field | Matched / Total | Accuracy |
|---|---|---|
${perFieldRows}

## 4. Per-Document Execution Log

| Document | Category | Pages / Sheets | Outcome | Latency |
|---|---|---|---|---|
${perDocRows}

## 5. Known Boundaries & Provider Notes

- **Deterministic Baseline vs Neural LLM Provider:** This benchmark ran with \`${summary.provider}\` so that CI and offline reviewers can reproduce exact metrics without paid external API calls. When \`LLM_PROVIDER=gemini\` or \`LLM_PROVIDER=openai\` is enabled with an API key, re-run \`npm run eval\` to measure neural extraction accuracy and network latency on unstructured layouts.
- **Scanned Image / PDF OCR Note:** Image and scanned-PDF OCR uses \`sharp\` preprocessing (auto-rotate, grayscale, contrast normalization, sharpening, low-DPI upscaling) + \`tesseract.js\`. Offline environments should set \`OCR_LANG_PATH\` to a local \`eng.traineddata\` directory so Tesseract does not require first-run CDN downloads.
`;

  await writeFile(
    path.join(process.cwd(), "docs", "evaluation-report.md"),
    reportMd,
    "utf8"
  );

  console.log(
    JSON.stringify(
      {
        status: "evaluation_complete",
        fieldAccuracyPct: summary.metrics.overallFieldAccuracyPct,
        validSuccessRatePct: summary.metrics.validDocumentSuccessRatePct,
        corruptCatchRatePct: summary.metrics.corruptInputRejectionRatePct,
        p50Ms,
        p95Ms,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

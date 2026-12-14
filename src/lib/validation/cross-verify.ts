import type { PoolClient } from "pg";
import type { Invoice, LedgerRow } from "@/lib/documents/types";
import type { Finding } from "./invoice";

export type ComparisonKind = "pdf_pdf" | "pdf_excel" | "doc_doc";
export type CrossVerificationStatus = "verified" | "mismatch" | "duplicate";

export type Discrepancy = {
  field: "totalAmount" | "subtotal" | "taxAmount" | "currency" | "invoiceDate" | "supplierName";
  expected: string | number | null;
  observed: string | number | null;
  message: string;
};

export type ComparableInvoiceRecord = {
  documentId: string;
  filename: string;
  mime: string;
  documentKind?: string | null;
  rowNumber?: number | null;
  sheetName?: string | null;
  ledgerRowId?: string | null;
  invoiceNumber: string;
  invoiceDate: string | null;
  supplierName: string | null;
  subtotal: number | null;
  taxAmount: number | null;
  totalAmount: number | null;
  currency: string | null;
};

export type CrossVerificationOutcome = {
  comparisonKind: ComparisonKind;
  status: CrossVerificationStatus;
  invoiceNumber: string;
  targetDocumentId: string;
  targetFilename: string;
  targetLedgerRowId: string | null;
  discrepancies: Discrepancy[];
  findings: Finding[];
};

const SPREADSHEET_MIMES = new Set([
  "text/csv",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
]);

const PDF_OR_IMAGE_MIMES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/tiff",
]);

export function normalizeInvoiceKey(value: string | null | undefined): string | null {
  if (!value) return null;
  const cleaned = value.trim().toLowerCase().replace(/^#+/, "").replace(/\s+/g, "");
  return cleaned.length > 0 ? cleaned : null;
}

function normalizeSupplier(value: string | null | undefined): string | null {
  if (!value) return null;
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/\b(inc|llc|ltd|corp|corporation|company|co)\b\.?/g, "")
    .replace(/[^\w]+/g, " ")
    .trim();
  return cleaned || null;
}

export function determineComparisonKind(mimeA: string, mimeB: string): ComparisonKind {
  const aIsPdfOrImg = PDF_OR_IMAGE_MIMES.has(mimeA);
  const bIsPdfOrImg = PDF_OR_IMAGE_MIMES.has(mimeB);
  const aIsSheet = SPREADSHEET_MIMES.has(mimeA);
  const bIsSheet = SPREADSHEET_MIMES.has(mimeB);

  if ((aIsPdfOrImg && bIsSheet) || (aIsSheet && bIsPdfOrImg)) {
    return "pdf_excel";
  }
  if (mimeA === "application/pdf" && mimeB === "application/pdf") {
    return "pdf_pdf";
  }
  return "doc_doc";
}

/**
 * Pure deterministic cross-document comparator supporting:
 * - PDF <-> Excel/CSV cross-verification (single-sheet invoices & multi-row control ledgers)
 * - PDF <-> PDF cross-verification (duplicate invoices vs invoice/receipt/PO counterparts)
 */
export function compareInvoiceRecords(
  source: ComparableInvoiceRecord,
  target: ComparableInvoiceRecord
): CrossVerificationOutcome {
  const comparisonKind = determineComparisonKind(source.mime, target.mime);
  const discrepancies: Discrepancy[] = [];
  const findings: Finding[] = [];

  const targetRef = target.rowNumber
    ? `${target.filename} (${target.sheetName ? `${target.sheetName}, ` : ""}row ${target.rowNumber})`
    : target.filename;

  const checkAmount = (
    field: "totalAmount" | "subtotal" | "taxAmount",
    label: string
  ) => {
    const srcVal = source[field];
    const tgtVal = target[field];
    if (
      srcVal !== null &&
      tgtVal !== null &&
      Number.isFinite(srcVal) &&
      Number.isFinite(tgtVal) &&
      Math.abs(srcVal - tgtVal) > 0.02
    ) {
      discrepancies.push({
        field,
        expected: tgtVal,
        observed: srcVal,
        message: `${label} (${srcVal.toFixed(2)}) differs from ${targetRef} (${tgtVal.toFixed(2)})`,
      });
    }
  };

  checkAmount("totalAmount", "Total amount");
  checkAmount("subtotal", "Subtotal");
  checkAmount("taxAmount", "Tax amount");

  if (
    source.currency &&
    target.currency &&
    source.currency.trim().toUpperCase() !== target.currency.trim().toUpperCase()
  ) {
    discrepancies.push({
      field: "currency",
      expected: target.currency.trim().toUpperCase(),
      observed: source.currency.trim().toUpperCase(),
      message: `Currency (${source.currency}) differs from ${targetRef} (${target.currency})`,
    });
  }

  if (
    source.invoiceDate &&
    target.invoiceDate &&
    source.invoiceDate.slice(0, 10) !== target.invoiceDate.slice(0, 10)
  ) {
    discrepancies.push({
      field: "invoiceDate",
      expected: target.invoiceDate.slice(0, 10),
      observed: source.invoiceDate.slice(0, 10),
      message: `Invoice date (${source.invoiceDate.slice(0, 10)}) differs from ${targetRef} (${target.invoiceDate.slice(0, 10)})`,
    });
  }

  const srcSupplier = normalizeSupplier(source.supplierName);
  const tgtSupplier = normalizeSupplier(target.supplierName);
  const suppliersMatchOrAbsent = !srcSupplier || !tgtSupplier || srcSupplier === tgtSupplier;

  if (!suppliersMatchOrAbsent && comparisonKind === "pdf_excel") {
    discrepancies.push({
      field: "supplierName",
      expected: target.supplierName,
      observed: source.supplierName,
      message: `Supplier (${source.supplierName}) differs from ${targetRef} (${target.supplierName})`,
    });
  }

  const codePrefix =
    comparisonKind === "pdf_excel" ? "cross_pdf_excel_mismatch" : "cross_pdf_pdf_mismatch";

  if (discrepancies.length > 0) {
    for (const d of discrepancies) {
      const isMonetary =
        d.field === "totalAmount" ||
        d.field === "subtotal" ||
        d.field === "taxAmount" ||
        d.field === "currency";
      findings.push({
        code: codePrefix,
        severity: isMonetary ? "error" : "warning",
        fieldPath: d.field,
        message: `[${comparisonKind === "pdf_excel" ? "PDF–Excel" : "PDF–PDF"} cross-check] ${d.message}`,
        expected: d.expected,
        observed: {
          value: d.observed,
          counterpartDocumentId: target.documentId,
          counterpartFilename: target.filename,
          rowNumber: target.rowNumber ?? undefined,
        },
      });
    }

    return {
      comparisonKind,
      status: "mismatch",
      invoiceNumber: source.invoiceNumber,
      targetDocumentId: target.documentId,
      targetFilename: target.filename,
      targetLedgerRowId: target.ledgerRowId ?? null,
      discrepancies,
      findings,
    };
  }

  // Amounts, currency, and dates are consistent!
  // Determine whether this is a cross-format / supporting-doc verification vs a same-format duplicate invoice.
  const srcKind = source.documentKind ?? "invoice";
  const tgtKind = target.documentKind ?? "invoice";
  const isSupportingPair =
    comparisonKind === "pdf_excel" ||
    (srcKind !== tgtKind &&
      (srcKind === "receipt" ||
        tgtKind === "receipt" ||
        srcKind === "purchase_order" ||
        tgtKind === "purchase_order" ||
        srcKind === "ledger" ||
        tgtKind === "ledger"));

  if (!isSupportingPair && suppliersMatchOrAbsent) {
    findings.push({
      code: "duplicate_invoice_candidate",
      severity: "warning",
      fieldPath: "invoiceNumber",
      message: `Another document (${target.filename}) has the same supplier and invoice number (${source.invoiceNumber}); review before accepting`,
      observed: {
        documentId: target.documentId,
        filename: target.filename,
      },
    });
    return {
      comparisonKind,
      status: "duplicate",
      invoiceNumber: source.invoiceNumber,
      targetDocumentId: target.documentId,
      targetFilename: target.filename,
      targetLedgerRowId: target.ledgerRowId ?? null,
      discrepancies: [],
      findings,
    };
  }

  return {
    comparisonKind,
    status: "verified",
    invoiceNumber: source.invoiceNumber,
    targetDocumentId: target.documentId,
    targetFilename: target.filename,
    targetLedgerRowId: target.ledgerRowId ?? null,
    discrepancies: [],
    findings: [],
  };
}

/**
 * Persists spreadsheet ledger rows (if applicable), matches against active revisions
 * and ledger rows across the tenant, writes `cross_verifications`, and returns findings.
 */
export async function persistAndRunCrossVerification(
  client: PoolClient,
  params: {
    tenantId: string;
    documentId: string;
    resultId: string;
    filename: string;
    detectedMime: string;
    invoice: Invoice;
  }
): Promise<{ findings: Finding[]; outcomes: CrossVerificationOutcome[] }> {
  const { tenantId, documentId, resultId, filename, detectedMime, invoice } = params;
  const findings: Finding[] = [];
  const outcomes: CrossVerificationOutcome[] = [];

  // Check whether migration 003 tables exist so older test DBs degrade gracefully
  const tableCheck = await client.query(
    "SELECT to_regclass('public.cross_verifications') AS cv, to_regclass('public.document_ledger_rows') AS lr"
  );
  const hasCrossTables = Boolean(tableCheck.rows[0]?.cv && tableCheck.rows[0]?.lr);

  if (!hasCrossTables) {
    // Fallback: active-revision duplicate check only
    if (invoice.invoiceNumber && invoice.supplierName) {
      const dup = await client.query(
        `SELECT d.id, d.original_filename
         FROM documents d
         JOIN extraction_results r ON r.id = d.current_result_id
         WHERE d.tenant_id = $1 AND d.id <> $2
           AND lower(trim(r.invoice_number)) = lower(trim($3))
           AND lower(trim(r.supplier_name)) = lower(trim($4))
         LIMIT 1`,
        [tenantId, documentId, invoice.invoiceNumber, invoice.supplierName]
      );
      if (dup.rowCount) {
        findings.push({
          code: "duplicate_invoice_candidate",
          severity: "warning",
          fieldPath: "invoiceNumber",
          message: `Another document (${dup.rows[0].original_filename}) has the same supplier and invoice number; review before accepting`,
          observed: { documentId: dup.rows[0].id },
        });
      }
    }
    return { findings, outcomes };
  }

  // Clear previous cross_verifications involving this document (both outbound and stale inbound links)
  // before recomputing active cross-document relationships for the new revision
  await client.query(
    "DELETE FROM cross_verifications WHERE tenant_id = $1 AND (source_document_id = $2 OR target_document_id = $2)",
    [tenantId, documentId]
  );

  // 1. If this document is a spreadsheet/CSV, persist its ledger rows
  const isSpreadsheet = SPREADSHEET_MIMES.has(detectedMime);
  const ledgerRowsToSave: LedgerRow[] =
    invoice.ledgerRows && invoice.ledgerRows.length > 0
      ? invoice.ledgerRows
      : isSpreadsheet && invoice.invoiceNumber
      ? [
          {
            rowNumber: 1,
            sheetName: null,
            invoiceNumber: invoice.invoiceNumber,
            invoiceDate: invoice.invoiceDate,
            supplierName: invoice.supplierName,
            customerName: invoice.customerName,
            subtotal: invoice.subtotal,
            taxAmount: invoice.taxAmount,
            totalAmount: invoice.totalAmount,
            currency: invoice.currency,
          },
        ]
      : [];

  const insertedLedgerRows: (LedgerRow & { id: string; normalizedKey: string })[] = [];
  for (const row of ledgerRowsToSave) {
    const normKey = normalizeInvoiceKey(row.invoiceNumber);
    if (!normKey) continue;
    const ins = await client.query(
      `INSERT INTO document_ledger_rows
        (tenant_id, document_id, result_id, row_number, sheet_name, invoice_number, normalized_invoice_number,
         invoice_date, supplier_name, customer_name, subtotal, tax_amount, total_amount, currency)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       RETURNING id`,
      [
        tenantId,
        documentId,
        resultId,
        row.rowNumber,
        row.sheetName ?? null,
        row.invoiceNumber,
        normKey,
        row.invoiceDate,
        row.supplierName,
        row.customerName,
        row.subtotal,
        row.taxAmount,
        row.totalAmount,
        row.currency,
      ]
    );
    insertedLedgerRows.push({ ...row, id: ins.rows[0].id, normalizedKey: normKey });
  }

  const comparedTargets = new Set<string>();

  // 2. If this document is a multi-row spreadsheet ledger, cross-verify each ledger row against existing active PDF/image documents
  if (isSpreadsheet && insertedLedgerRows.length > 1) {
    const keys = Array.from(new Set(insertedLedgerRows.map((r) => r.normalizedKey)));
    const matches = await client.query(
      `SELECT d.id AS document_id, d.original_filename, d.detected_mime, d.current_result_id,
              r.invoice_number, r.invoice_date::text AS invoice_date, r.supplier_name,
              r.subtotal, r.tax_amount, r.total_amount, r.currency, r.raw_json
       FROM documents d
       JOIN extraction_results r ON r.id = d.current_result_id
       WHERE d.tenant_id = $1 AND d.id <> $2
         AND regexp_replace(lower(trim(coalesce(r.invoice_number, ''))), '^#+|\\s+', '', 'g') = ANY($3::text[])`,
      [tenantId, documentId, keys]
    );

    for (const target of matches.rows) {
      const targetKey = normalizeInvoiceKey(target.invoice_number);
      const matchingRow = insertedLedgerRows.find((r) => r.normalizedKey === targetKey);
      if (!matchingRow) continue;

      const pairKey = `${target.document_id}:${matchingRow.id}`;
      if (comparedTargets.has(pairKey)) continue;
      comparedTargets.add(pairKey);

      const outcome = compareInvoiceRecords(
        {
          documentId,
          filename,
          mime: detectedMime,
          documentKind: "ledger",
          rowNumber: matchingRow.rowNumber,
          sheetName: matchingRow.sheetName ?? null,
          ledgerRowId: matchingRow.id,
          invoiceNumber: matchingRow.invoiceNumber,
          invoiceDate: matchingRow.invoiceDate,
          supplierName: matchingRow.supplierName,
          subtotal: matchingRow.subtotal,
          taxAmount: matchingRow.taxAmount,
          totalAmount: matchingRow.totalAmount,
          currency: matchingRow.currency,
        },
        {
          documentId: target.document_id,
          filename: target.original_filename,
          mime: target.detected_mime,
          documentKind: target.raw_json?.documentKind ?? "invoice",
          invoiceNumber: target.invoice_number,
          invoiceDate: target.invoice_date,
          supplierName: target.supplier_name,
          subtotal: target.subtotal === null ? null : Number(target.subtotal),
          taxAmount: target.tax_amount === null ? null : Number(target.tax_amount),
          totalAmount: target.total_amount === null ? null : Number(target.total_amount),
          currency: target.currency?.trim() ?? null,
        }
      );

      outcomes.push(outcome);
      findings.push(...outcome.findings);

      await client.query(
        `INSERT INTO cross_verifications
          (tenant_id, source_document_id, source_result_id, target_document_id, target_ledger_row_id,
           comparison_kind, status, invoice_number, counterpart_filename, discrepancies)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          tenantId,
          documentId,
          resultId,
          outcome.targetDocumentId,
          matchingRow.id,
          outcome.comparisonKind,
          outcome.status,
          outcome.invoiceNumber,
          outcome.targetFilename,
          JSON.stringify(outcome.discrepancies),
        ]
      );
    }

    return { findings, outcomes };
  }

  // 3. Single-invoice document (PDF, image, or single-invoice spreadsheet):
  //    Match against (A) active spreadsheet ledger rows and (B) active extraction_results on other documents
  const normInv = normalizeInvoiceKey(invoice.invoiceNumber);
  if (!normInv) return { findings, outcomes };

  const sourceRecord: ComparableInvoiceRecord = {
    documentId,
    filename,
    mime: detectedMime,
    documentKind: invoice.documentKind ?? "invoice",
    invoiceNumber: invoice.invoiceNumber!,
    invoiceDate: invoice.invoiceDate,
    supplierName: invoice.supplierName,
    subtotal: invoice.subtotal,
    taxAmount: invoice.taxAmount,
    totalAmount: invoice.totalAmount,
    currency: invoice.currency,
  };

  // 3A. Match against active spreadsheet ledger rows (`document_ledger_rows`)
  const ledgerMatches = await client.query(
    `SELECT lr.id AS ledger_row_id, lr.document_id, lr.row_number, lr.sheet_name,
            lr.invoice_number, lr.invoice_date::text AS invoice_date, lr.supplier_name,
            lr.subtotal, lr.tax_amount, lr.total_amount, lr.currency,
            d.original_filename, d.detected_mime
     FROM document_ledger_rows lr
     JOIN documents d ON d.id = lr.document_id
     WHERE lr.tenant_id = $1
       AND lr.document_id <> $2
       AND lr.result_id = d.current_result_id
       AND lr.normalized_invoice_number = $3`,
    [tenantId, documentId, normInv]
  );

  const matchedSpreadsheetDocIds = new Set<string>();
  for (const lr of ledgerMatches.rows) {
    matchedSpreadsheetDocIds.add(lr.document_id);
    const outcome = compareInvoiceRecords(sourceRecord, {
      documentId: lr.document_id,
      filename: lr.original_filename,
      mime: lr.detected_mime,
      documentKind: "ledger",
      rowNumber: Number(lr.row_number),
      sheetName: lr.sheet_name,
      ledgerRowId: lr.ledger_row_id,
      invoiceNumber: lr.invoice_number,
      invoiceDate: lr.invoice_date,
      supplierName: lr.supplier_name,
      subtotal: lr.subtotal === null ? null : Number(lr.subtotal),
      taxAmount: lr.tax_amount === null ? null : Number(lr.tax_amount),
      totalAmount: lr.total_amount === null ? null : Number(lr.total_amount),
      currency: lr.currency?.trim() ?? null,
    });

    outcomes.push(outcome);
    findings.push(...outcome.findings);

    await client.query(
      `INSERT INTO cross_verifications
        (tenant_id, source_document_id, source_result_id, target_document_id, target_ledger_row_id,
         comparison_kind, status, invoice_number, counterpart_filename, discrepancies)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        tenantId,
        documentId,
        resultId,
        outcome.targetDocumentId,
        lr.ledger_row_id,
        outcome.comparisonKind,
        outcome.status,
        outcome.invoiceNumber,
        outcome.targetFilename,
        JSON.stringify(outcome.discrepancies),
      ]
    );
  }

  // 3B. Match against active `extraction_results` of other non-ledger documents (PDF <-> PDF, image <-> PDF, etc.)
  const docMatches = await client.query(
    `SELECT d.id AS document_id, d.original_filename, d.detected_mime,
            r.invoice_number, r.invoice_date::text AS invoice_date, r.supplier_name,
            r.subtotal, r.tax_amount, r.total_amount, r.currency, r.raw_json
     FROM documents d
     JOIN extraction_results r ON r.id = d.current_result_id
     WHERE d.tenant_id = $1
       AND d.id <> $2
       AND regexp_replace(lower(trim(coalesce(r.invoice_number, ''))), '^#+|\\s+', '', 'g') = $3`,
    [tenantId, documentId, normInv]
  );

  for (const doc of docMatches.rows) {
    if (matchedSpreadsheetDocIds.has(doc.document_id)) continue;
    const outcome = compareInvoiceRecords(sourceRecord, {
      documentId: doc.document_id,
      filename: doc.original_filename,
      mime: doc.detected_mime,
      documentKind: doc.raw_json?.documentKind ?? "invoice",
      invoiceNumber: doc.invoice_number,
      invoiceDate: doc.invoice_date,
      supplierName: doc.supplier_name,
      subtotal: doc.subtotal === null ? null : Number(doc.subtotal),
      taxAmount: doc.tax_amount === null ? null : Number(doc.tax_amount),
      totalAmount: doc.total_amount === null ? null : Number(doc.total_amount),
      currency: doc.currency?.trim() ?? null,
    });

    outcomes.push(outcome);
    findings.push(...outcome.findings);

    await client.query(
      `INSERT INTO cross_verifications
        (tenant_id, source_document_id, source_result_id, target_document_id, target_ledger_row_id,
         comparison_kind, status, invoice_number, counterpart_filename, discrepancies)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        tenantId,
        documentId,
        resultId,
        outcome.targetDocumentId,
        null,
        outcome.comparisonKind,
        outcome.status,
        outcome.invoiceNumber,
        outcome.targetFilename,
        JSON.stringify(outcome.discrepancies),
      ]
    );
  }

  return { findings, outcomes };
}

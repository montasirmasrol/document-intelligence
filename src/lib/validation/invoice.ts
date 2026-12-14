import type { Invoice } from "@/lib/documents/types";

export type Finding = {
  code: string;
  severity: "info" | "warning" | "error";
  fieldPath: string | null;
  message: string;
  expected?: unknown;
  observed?: unknown;
};

export function validateInvoice(
  invoice: Invoice,
  pages: { text: string; confidence?: number; number?: number }[]
): Finding[] {
  const findings: Finding[] = [];

  // 1. Empty text extraction check
  if (!pages.length || pages.every((page) => !page.text.trim())) {
    findings.push({
      code: "no_text_extracted",
      severity: "error",
      fieldPath: null,
      message: "No readable text was extracted from this file",
    });
  }

  // 2. Required fields (skip single-invoice required warning only if pure multi-invoice ledger with valid rows)
  const isMultiRowLedger =
    invoice.documentKind === "ledger" && (invoice.ledgerRows?.length ?? 0) > 1;
  if (!isMultiRowLedger) {
    for (const [field, label] of [
      ["invoiceNumber", "Invoice number"],
      ["invoiceDate", "Invoice date"],
      ["supplierName", "Supplier name"],
      ["totalAmount", "Total amount"],
    ] as const) {
      if (invoice[field] === null || invoice[field] === "") {
        findings.push({
          code: "missing_required_field",
          severity: "warning",
          fieldPath: field,
          message: `${label} was not confidently extracted`,
        });
      }
    }
  }

  // 3. Date plausibility & calendar format check
  if (invoice.invoiceDate !== null && invoice.invoiceDate !== "") {
    const validIso = /^\d{4}-\d{2}-\d{2}$/.test(invoice.invoiceDate);
    const parsed = validIso ? new Date(`${invoice.invoiceDate}T00:00:00.000Z`) : null;
    if (
      !parsed ||
      !Number.isFinite(parsed.getTime()) ||
      parsed.toISOString().slice(0, 10) !== invoice.invoiceDate
    ) {
      findings.push({
        code: "invalid_date",
        severity: "error",
        fieldPath: "invoiceDate",
        message: "Invoice date is not a valid calendar date in YYYY-MM-DD format",
        observed: invoice.invoiceDate,
      });
    } else {
      const year = parsed.getUTCFullYear();
      const maxFutureMs = Date.now() + 366 * 24 * 60 * 60 * 1000;
      if (year < 1990 || parsed.getTime() > maxFutureMs) {
        findings.push({
          code: "implausible_date",
          severity: "warning",
          fieldPath: "invoiceDate",
          message: "Invoice date falls outside the plausible business date range",
          observed: invoice.invoiceDate,
        });
      }
    }
  }

  // 4. Currency format & cross-line consistency
  if (invoice.currency !== null && invoice.currency !== "") {
    if (!/^[A-Z]{3}$/.test(invoice.currency)) {
      findings.push({
        code: "invalid_currency",
        severity: "warning",
        fieldPath: "currency",
        message: "Currency should be a 3-letter ISO 4217 code (e.g. USD, EUR, BDT)",
        observed: invoice.currency,
      });
    }
  }

  // 5. Header monetary amount checks (non-negative, finite, within NUMERIC(18,4) bounds)
  for (const field of ["subtotal", "taxAmount", "totalAmount"] as const) {
    const value = invoice[field];
    if (value !== null && (!Number.isFinite(value) || value < 0 || Math.abs(value) >= 1e14)) {
      findings.push({
        code: "invalid_amount",
        severity: "error",
        fieldPath: field,
        message: `${field} must be a non-negative finite amount within supported precision`,
        observed: Number.isFinite(value) ? value : String(value),
      });
    }
  }

  // 6. Subtotal + Tax == Total consistency check
  if (
    invoice.subtotal !== null &&
    invoice.taxAmount !== null &&
    invoice.totalAmount !== null &&
    Number.isFinite(invoice.subtotal) &&
    Number.isFinite(invoice.taxAmount) &&
    Number.isFinite(invoice.totalAmount)
  ) {
    const expected = Math.round((invoice.subtotal + invoice.taxAmount) * 100) / 100;
    if (Math.abs(expected - invoice.totalAmount) > 0.02) {
      findings.push({
        code: "total_mismatch",
        severity: "error",
        fieldPath: "totalAmount",
        message: "Total does not equal subtotal plus tax",
        expected,
        observed: invoice.totalAmount,
      });
    }
  }

  // 7. Line-item validation (individual math, negative values, currency consistency, and sum vs subtotal/total)
  if (invoice.lineItems.length > 0) {
    let lineSum = 0;
    let countedLines = 0;

    invoice.lineItems.forEach((item, idx) => {
      const lineNum = idx + 1;
      if (item.amount !== null) {
        if (!Number.isFinite(item.amount) || item.amount < 0 || Math.abs(item.amount) >= 1e14) {
          findings.push({
            code: "invalid_line_item_amount",
            severity: "error",
            fieldPath: `lineItems[${idx}].amount`,
            message: `Line item ${lineNum} has an invalid or negative amount`,
            observed: Number.isFinite(item.amount) ? item.amount : String(item.amount),
          });
        } else {
          lineSum += item.amount;
          countedLines++;
        }
      }

      if (
        item.quantity !== null &&
        item.unitPrice !== null &&
        item.amount !== null &&
        Number.isFinite(item.quantity) &&
        Number.isFinite(item.unitPrice) &&
        Number.isFinite(item.amount)
      ) {
        const expectedLine = Math.round(item.quantity * item.unitPrice * 100) / 100;
        if (Math.abs(expectedLine - item.amount) > 0.05) {
          findings.push({
            code: "line_item_math_mismatch",
            severity: "warning",
            fieldPath: `lineItems[${idx}].amount`,
            message: `Line item ${lineNum} amount (${item.amount.toFixed(2)}) does not equal quantity × unit price (${expectedLine.toFixed(2)})`,
            expected: expectedLine,
            observed: item.amount,
          });
        }
      }

      if (
        item.currency &&
        invoice.currency &&
        item.currency.toUpperCase() !== invoice.currency.toUpperCase()
      ) {
        findings.push({
          code: "inconsistent_line_currency",
          severity: "warning",
          fieldPath: `lineItems[${idx}].currency`,
          message: `Line item ${lineNum} currency (${item.currency}) differs from header currency (${invoice.currency})`,
          expected: invoice.currency,
          observed: item.currency,
        });
      }
    });

    if (countedLines === invoice.lineItems.length && countedLines > 0) {
      const roundedSum = Math.round(lineSum * 100) / 100;
      const tolerance = Math.max(0.03, countedLines * 0.01);
      if (invoice.subtotal !== null && Number.isFinite(invoice.subtotal)) {
        if (Math.abs(roundedSum - invoice.subtotal) > tolerance) {
          findings.push({
            code: "subtotal_line_items_mismatch",
            severity: "error",
            fieldPath: "subtotal",
            message: `Subtotal (${invoice.subtotal.toFixed(2)}) does not match the sum of line items (${roundedSum.toFixed(2)})`,
            expected: roundedSum,
            observed: invoice.subtotal,
          });
        }
      } else if (
        invoice.totalAmount !== null &&
        Number.isFinite(invoice.totalAmount) &&
        (invoice.taxAmount === null || invoice.taxAmount === 0)
      ) {
        if (Math.abs(roundedSum - invoice.totalAmount) > tolerance) {
          findings.push({
            code: "subtotal_line_items_mismatch",
            severity: "warning",
            fieldPath: "totalAmount",
            message: `Total amount (${invoice.totalAmount.toFixed(2)}) does not match the sum of line items (${roundedSum.toFixed(2)})`,
            expected: roundedSum,
            observed: invoice.totalAmount,
          });
        }
      }
    }
  }

  // 8. OCR confidence threshold check
  pages.forEach((page, index) => {
    if (page.confidence !== undefined && Number.isFinite(page.confidence)) {
      const score = page.confidence <= 1 && page.confidence > 0 ? page.confidence * 100 : page.confidence;
      if (score < 45) {
        findings.push({
          code: "low_ocr_confidence",
          severity: "warning",
          fieldPath: null,
          message: `OCR confidence is low on page ${page.number ?? index + 1} (${score.toFixed(1)}%); compare the text with the source image`,
          observed: Math.round(score * 10) / 10,
        });
      }
    }
  });

  return findings;
}

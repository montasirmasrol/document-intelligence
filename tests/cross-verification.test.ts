import { describe, expect, it } from "vitest";
import { compareInvoiceRecords } from "@/lib/validation/cross-verify";

describe("PDF-PDF and PDF-Excel cross-document verification", () => {
  it("verifies a matching PDF invoice against an Excel control ledger row (PDF-Excel)", () => {
    const outcome = compareInvoiceRecords(
      {
        documentId: "doc-pdf-1",
        filename: "invoice-501.pdf",
        mime: "application/pdf",
        documentKind: "invoice",
        invoiceNumber: "INV-501",
        invoiceDate: "2026-04-01",
        supplierName: "Acme Corp.",
        subtotal: 1000,
        taxAmount: 100,
        totalAmount: 1100,
        currency: "USD",
      },
      {
        documentId: "doc-xlsx-1",
        filename: "april-ap-ledger.xlsx",
        mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        documentKind: "ledger",
        rowNumber: 12,
        sheetName: "April",
        invoiceNumber: "inv-501",
        invoiceDate: "2026-04-01",
        supplierName: "Acme Corporation",
        subtotal: 1000,
        taxAmount: 100,
        totalAmount: 1100,
        currency: "USD",
      }
    );

    expect(outcome.comparisonKind).toBe("pdf_excel");
    expect(outcome.status).toBe("verified");
    expect(outcome.discrepancies).toHaveLength(0);
    expect(outcome.findings).toHaveLength(0);
  });

  it("flags PDF-Excel financial discrepancies with expected vs observed amounts", () => {
    const outcome = compareInvoiceRecords(
      {
        documentId: "doc-pdf-2",
        filename: "invoice-502.pdf",
        mime: "application/pdf",
        invoiceNumber: "INV-502",
        invoiceDate: "2026-04-02",
        supplierName: "Beta Logistics",
        subtotal: 400,
        taxAmount: 40,
        totalAmount: 490, // overbilled vs Excel ledger!
        currency: "USD",
      },
      {
        documentId: "doc-xlsx-1",
        filename: "april-ap-ledger.xlsx",
        mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        rowNumber: 13,
        invoiceNumber: "INV-502",
        invoiceDate: "2026-04-02",
        supplierName: "Beta Logistics",
        subtotal: 400,
        taxAmount: 40,
        totalAmount: 440,
        currency: "USD",
      }
    );

    expect(outcome.comparisonKind).toBe("pdf_excel");
    expect(outcome.status).toBe("mismatch");
    expect(outcome.discrepancies).toHaveLength(1);
    expect(outcome.findings[0]).toMatchObject({
      code: "cross_pdf_excel_mismatch",
      severity: "error",
      fieldPath: "totalAmount",
      expected: 440,
    });
  });

  it("distinguishes PDF-PDF duplicate invoices from PDF invoice vs PDF receipt cross-verification", () => {
    const duplicate = compareInvoiceRecords(
      {
        documentId: "pdf-a",
        filename: "inv-a.pdf",
        mime: "application/pdf",
        documentKind: "invoice",
        invoiceNumber: "INV-77",
        invoiceDate: "2026-04-05",
        supplierName: "Delta Ltd",
        subtotal: 100,
        taxAmount: 10,
        totalAmount: 110,
        currency: "USD",
      },
      {
        documentId: "pdf-b",
        filename: "inv-a-copy.pdf",
        mime: "application/pdf",
        documentKind: "invoice",
        invoiceNumber: "INV-77",
        invoiceDate: "2026-04-05",
        supplierName: "Delta Ltd",
        subtotal: 100,
        taxAmount: 10,
        totalAmount: 110,
        currency: "USD",
      }
    );
    expect(duplicate.comparisonKind).toBe("pdf_pdf");
    expect(duplicate.status).toBe("duplicate");
    expect(duplicate.findings[0].code).toBe("duplicate_invoice_candidate");

    const receiptVerified = compareInvoiceRecords(
      {
        documentId: "pdf-inv",
        filename: "inv-88.pdf",
        mime: "application/pdf",
        documentKind: "invoice",
        invoiceNumber: "INV-88",
        invoiceDate: "2026-04-06",
        supplierName: "Delta Ltd",
        subtotal: 100,
        taxAmount: 10,
        totalAmount: 110,
        currency: "USD",
      },
      {
        documentId: "pdf-rcpt",
        filename: "payment-receipt-88.pdf",
        mime: "application/pdf",
        documentKind: "receipt",
        invoiceNumber: "INV-88",
        invoiceDate: "2026-04-06",
        supplierName: "Delta Ltd",
        subtotal: 100,
        taxAmount: 10,
        totalAmount: 110,
        currency: "USD",
      }
    );
    expect(receiptVerified.comparisonKind).toBe("pdf_pdf");
    expect(receiptVerified.status).toBe("verified");
    expect(receiptVerified.findings).toHaveLength(0);
  });
});

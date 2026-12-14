import { describe, expect, it } from "vitest";
import { extractInvoice } from "@/lib/extraction/mock";
import { validateInvoice } from "@/lib/validation/invoice";

describe("conservative invoice extraction", () => {
  it("extracts only explicitly labeled values and leaves absent fields null", () => {
    const invoice = extractInvoice("Invoice No: INV-42\nInvoice Date: 2026-02-01\nSupplier: Acme Ltd\nSubtotal: USD $100.00\nTax: USD $10.00\nTotal: USD $110.00");
    expect(invoice).toMatchObject({ invoiceNumber: "INV-42", invoiceDate: "2026-02-01", supplierName: "Acme Ltd", subtotal: 100, taxAmount: 10, totalAmount: 110, currency: "USD", customerName: null });
  });

  it("does not invent values from unrelated prose", () => {
    const invoice = extractInvoice("We appreciate your business. Payment due in 30 days.");
    expect(invoice.invoiceNumber).toBeNull();
    expect(invoice.totalAmount).toBeNull();
    expect(invoice.lineItems).toEqual([]);
  });

  it("extracts spreadsheet-style labels and rejects invalid dates or unsafe amounts", () => {
    const invoice = extractInvoice("Invoice Number | INV-7\nInvoice Date | 2026-02-30\nSupplier | Acme\nSubtotal | 100\nTax | 5\nTotal | 999999999999999999999");
    expect(invoice).toMatchObject({ invoiceNumber: "INV-7", supplierName: "Acme", subtotal: 100, taxAmount: 5, invoiceDate: null, totalAmount: null });
  });
});

describe("deterministic validation", () => {
  it("flags required values that were not extracted", () => {
    const findings = validateInvoice(extractInvoice(""), [{ text: "" }]);
    expect(findings.map((finding) => finding.code)).toContain("missing_required_field");
    expect(findings.map((finding) => finding.code)).toContain("no_text_extracted");
  });

  it("flags inconsistent subtotal, tax, and total values", () => {
    const invoice = extractInvoice("Subtotal: 100\nTax: 5\nTotal: 107");
    expect(validateInvoice(invoice, [{ text: "amounts" }]).map((finding) => finding.code)).toContain("total_mismatch");
  });
});

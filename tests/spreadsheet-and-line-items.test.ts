import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { parseDocument } from "@/lib/documents/parse";
import { extractInvoice } from "@/lib/extraction/mock";
import { validateInvoice } from "@/lib/validation/invoice";

describe("spreadsheet layouts, line-item extraction, and arithmetic validation", () => {
  it("extracts full invoice fields from a horizontal header+row CSV", async () => {
    const csv = Buffer.from(
      "Invoice Number,Invoice Date,Supplier,Customer,Subtotal,Tax,Total,Currency\n" +
        "INV-1001,2026-03-15,Acme Corp,Globex Inc,500.00,50.00,550.00,USD\n"
    );
    let text = "";
    for await (const seg of parseDocument("csv", csv)) text += seg.text;
    const invoice = extractInvoice(text);

    expect(invoice).toMatchObject({
      invoiceNumber: "INV-1001",
      invoiceDate: "2026-03-15",
      supplierName: "Acme Corp",
      customerName: "Globex Inc",
      subtotal: 500,
      taxAmount: 50,
      totalAmount: 550,
      currency: "USD",
    });
    expect(validateInvoice(invoice, [{ text }])).toHaveLength(0);
  });

  it("extracts headers, line items, and right-aligned totals from a multi-column Excel workbook", async () => {
    const wb = XLSX.utils.book_new();
    const sheet = XLSX.utils.aoa_to_sheet([
      ["Supplier", "Apex Industrial", "", "Invoice Number", "INV-2002"],
      ["Customer", "Wayne Enterprises", "", "Invoice Date", "2026-03-20"],
      ["", "", "", "Currency", "EUR"],
      ["Description", "Qty", "Unit Price", "Amount", ""],
      ["Precision Valves", 4, 125, 500, ""],
      ["Hydraulic Seals", 2, 150, 300, ""],
      ["", "", "Subtotal", 800, ""],
      ["", "", "Tax", 80, ""],
      ["", "", "Total", 880, ""],
    ]);
    XLSX.utils.book_append_sheet(wb, sheet, "Invoice");
    const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;

    let text = "";
    for await (const seg of parseDocument("xlsx", buf)) text += seg.text;
    const invoice = extractInvoice(text);

    expect(invoice).toMatchObject({
      invoiceNumber: "INV-2002",
      invoiceDate: "2026-03-20",
      supplierName: "Apex Industrial",
      customerName: "Wayne Enterprises",
      subtotal: 800,
      taxAmount: 80,
      totalAmount: 880,
      currency: "EUR",
    });
    expect(invoice.lineItems).toHaveLength(2);
    expect(invoice.lineItems[0]).toMatchObject({
      description: "Precision Valves",
      quantity: 4,
      unitPrice: 125,
      amount: 500,
    });
    expect(validateInvoice(invoice, [{ text }])).toHaveLength(0);
  });

  it("parses multi-row AP ledger spreadsheets into ledgerRows for cross-verification", async () => {
    const ledgerCsv = Buffer.from(
      "Invoice Number,Invoice Date,Supplier,Subtotal,Tax,Total,Currency\n" +
        "INV-301,2026-05-01,Vendor A,100.00,10.00,110.00,USD\n" +
        "INV-302,2026-05-02,Vendor B,200.00,20.00,220.00,USD\n" +
        "INV-303,2026-05-03,Vendor C,300.00,30.00,330.00,USD\n"
    );
    let text = "";
    for await (const seg of parseDocument("csv", ledgerCsv)) text += seg.text;
    const invoice = extractInvoice(text);

    expect(invoice.documentKind).toBe("ledger");
    expect(invoice.ledgerRows).toHaveLength(3);
    expect(invoice.ledgerRows?.[2]).toMatchObject({
      invoiceNumber: "INV-303",
      supplierName: "Vendor C",
      totalAmount: 330,
    });
  });

  it("flags line-item sum mismatches, quantity*price mismatches, and bad currency codes", () => {
    const findings = validateInvoice(
      {
        invoiceNumber: "INV-ERR-1",
        invoiceDate: "2026-03-10",
        supplierName: "Test Vendor",
        customerName: null,
        subtotal: 500,
        taxAmount: 50,
        totalAmount: 550,
        currency: "US$",
        lineItems: [
          { description: "Service A", quantity: 2, unitPrice: 100, amount: 250 }, // 2*100 != 250
          { description: "Service B", quantity: 1, unitPrice: 100, amount: 100 }, // sum = 350 != 500
        ],
      },
      [{ text: "Invoice text" }]
    );

    const codes = findings.map((f) => f.code);
    expect(codes).toContain("line_item_math_mismatch");
    expect(codes).toContain("subtotal_line_items_mismatch");
    expect(codes).toContain("invalid_currency");
  });
});

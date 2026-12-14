import { describe, expect, it } from "vitest";
import { parseDocument } from "@/lib/documents/parse";
import { extractInvoice } from "@/lib/extraction/mock";
import { buildSmartExtractionContext } from "../worker/index";

function buildMultiLinePdf(lines: string[], pageCount = 1): Buffer {
  // Build a valid multi-page PDF 1.4 with separate positioned lines per page
  const objects: string[] = [];
  // Obj 1: Catalog, Obj 2: Pages, Obj 3: Font
  const pageObjIds: number[] = [];
  let nextId = 4;

  const pageEntries: { pageId: number; contentId: number; stream: string }[] = [];
  for (let p = 0; p < pageCount; p++) {
    const pageId = nextId++;
    const contentId = nextId++;
    pageObjIds.push(pageId);
    const cmds = ["BT /F1 11 Tf"];
    let y = 740;
    const pageLines = p === 0 ? lines : [`Page ${p + 1} continuation`, ...(p === pageCount - 1 ? ["Total: USD 1250.00"] : [])];
    for (const line of pageLines) {
      const escaped = line.replace(/([()\\])/g, "\\$1");
      cmds.push(`1 0 0 1 36 ${y} Tm (${escaped}) Tj`);
      y -= 18;
    }
    cmds.push("ET");
    pageEntries.push({ pageId, contentId, stream: cmds.join("\n") });
  }

  objects.push("1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj");
  objects.push(
    `2 0 obj << /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageCount} >> endobj`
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
  for (let i = 1; i < offsets.length; i++) {
    body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`;
  return Buffer.from(body, "utf8");
}

describe("PDF parsing, 1000-page windowing, and failure scenarios", () => {
  it("preserves multi-line breaks on digital PDFs and reports progress_total upfront", async () => {
    const pdfBuf = buildMultiLinePdf(
      [
        "Invoice Number: INV-2026-88",
        "Invoice Date: 2026-04-10",
        "Supplier: Horizon Cloud Systems",
        "Customer: Northwind Traders",
        "1. Dedicated Server   2 x 500.00 = 1000.00",
        "2. Managed Backup     1 x 250.00 = 250.00",
        "Subtotal: USD 1250.00",
        "Tax: USD 125.00",
        "Total: USD 1375.00",
      ],
      2
    );

    let reportedTotal = 0;
    const segments = [];
    for await (const seg of parseDocument("pdf", pdfBuf, {
      onProgressTotal: (total) => {
        reportedTotal = total;
      },
    })) {
      segments.push(seg);
    }

    expect(reportedTotal).toBe(2);
    expect(segments).toHaveLength(2);
    expect(segments[0].text).toContain("\n");

    const extracted = extractInvoice(segments[0].text);
    expect(extracted.invoiceNumber).toBe("INV-2026-88");
    expect(extracted.invoiceDate).toBe("2026-04-10");
    expect(extracted.supplierName).toBe("Horizon Cloud Systems");
    expect(extracted.customerName).toBe("Northwind Traders");
    expect(extracted.subtotal).toBe(1250);
    expect(extracted.taxAmount).toBe(125);
    expect(extracted.totalAmount).toBe(1375);
    expect(extracted.currency).toBe("USD");
    expect(extracted.lineItems).toHaveLength(2);
  });

  it("skips already checkpointed PDF pages on worker resume", async () => {
    const pdfBuf = buildMultiLinePdf(["Invoice No: INV-RESUME-1"], 3);
    const segments = [];
    for await (const seg of parseDocument("pdf", pdfBuf, new Set([1, 2]))) {
      segments.push(seg);
    }
    expect(segments).toHaveLength(1);
    expect(segments[0].number).toBe(3);
  });

  it("retains head, high-signal, and page-1000 tail totals in buildSmartExtractionContext", () => {
    const pages = Array.from({ length: 1000 }, (_, i) => ({
      number: i + 1,
      text:
        i === 0
          ? "Invoice No: INV-1000PG\nSupplier: MegaVendor Ltd"
          : i === 999
          ? "Grand Summary Page 1000\nSubtotal: 40000.00\nTax: 4000.00\nTotal: USD 44000.00"
          : `Transaction log filler line `.repeat(15),
    }));

    const context = buildSmartExtractionContext(pages);
    expect(context).toContain("INV-1000PG");
    expect(context).toContain("Total: USD 44000.00");
    const extracted = extractInvoice(context);
    expect(extracted.invoiceNumber).toBe("INV-1000PG");
    expect(extracted.totalAmount).toBe(44000);
  });

  it("classifies corrupted PDFs, corrupted images, non-workbook ZIPs, and empty files with explicit codes", async () => {
    await expect(async () => {
      for await (const _ of parseDocument("pdf", Buffer.from("%PDF-1.4\ncorrupt-garbage-xref"))) {
        void _;
      }
    }).rejects.toMatchObject({ code: "CORRUPT_DOCUMENT" });

    await expect(async () => {
      for await (const _ of parseDocument("png", Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2]))) {
        void _;
      }
    }).rejects.toMatchObject({ code: "CORRUPT_DOCUMENT" });

    await expect(async () => {
      for await (const _ of parseDocument("xlsx", Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0]))) {
        void _;
      }
    }).rejects.toMatchObject({ code: "CORRUPT_DOCUMENT" });

    await expect(async () => {
      for await (const _ of parseDocument("csv", Buffer.from("   \n  \n"))) {
        void _;
      }
    }).rejects.toMatchObject({ code: "EMPTY_DOCUMENT" });
  });
});

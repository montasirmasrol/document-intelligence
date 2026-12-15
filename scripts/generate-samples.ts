import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import sharp from "sharp";
import * as XLSX from "xlsx";

function createPdf(pageLines: string[][]): Buffer {
  const objects: string[] = [];
  const pageObjIds: number[] = [];
  let nextId = 4;
  const pageEntries: { pageId: number; contentId: number; stream: string }[] = [];

  for (let p = 0; p < pageLines.length; p++) {
    const pageId = nextId++;
    const contentId = nextId++;
    pageObjIds.push(pageId);
    const cmds = ["BT /F1 12 Tf"];
    let y = 742;
    for (const line of pageLines[p]) {
      const esc = line.replace(/([()\\])/g, "\\$1");
      cmds.push(`1 0 0 1 44 ${y} Tm (${esc}) Tj`);
      y -= 20;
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

function renderScannedInvoicePng(title: string, lines: string[]): Buffer {
  const width = 1240;
  const height = 1560;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");

  // Warm off-white scanned paper background
  ctx.fillStyle = "#f9f8f4";
  ctx.fillRect(0, 0, width, height);

  // Subtle border & header bar
  ctx.strokeStyle = "#d4d2c8";
  ctx.lineWidth = 3;
  ctx.strokeRect(48, 48, width - 96, height - 96);

  ctx.fillStyle = "#18221d";
  ctx.font = "bold 40px Arial";
  ctx.fillText(title, 92, 130);

  ctx.strokeStyle = "#2b3830";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(92, 158);
  ctx.lineTo(width - 92, 158);
  ctx.stroke();

  ctx.font = "28px Arial";
  let y = 224;
  for (const line of lines) {
    if (line === "---") {
      ctx.strokeStyle = "#c4c8c5";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(92, y - 12);
      ctx.lineTo(width - 92, y - 12);
      ctx.stroke();
      y += 28;
      continue;
    }
    const isTotal = /^Total:/i.test(line);
    ctx.font = isTotal ? "bold 32px Arial" : "28px Arial";
    ctx.fillStyle = "#141c18";
    ctx.fillText(line, 92, y);
    y += 52;
  }

  return canvas.toBuffer("image/png");
}

function createWorkbook(
  sheets: { name: string; rows: (string | number)[][] }[],
  bookType: "xlsx" | "biff8" = "xlsx"
): Buffer {
  const wb = XLSX.utils.book_new();
  for (const s of sheets) {
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(s.rows), s.name);
  }
  return XLSX.write(wb, { type: "buffer", bookType }) as Buffer;
}

async function main() {
  const outDir = path.join(process.cwd(), "sample-documents");
  const negDir = path.join(outDir, "negative-samples");
  await mkdir(outDir, { recursive: true });
  await mkdir(negDir, { recursive: true });

  // 1. Clean Digital PDF Invoice (cloud hosting — also demonstrates Semantic Search!)
  await writeFile(
    path.join(outDir, "01-clean-cloud-invoice-101.pdf"),
    createPdf([
      [
        "INVOICE",
        "Invoice Number: INV-2026-101",
        "Invoice Date: 2026-05-10",
        "Supplier: Amazon Web Services",
        "Customer: Sterling Fintech Corp",
        "Currency: USD",
        "Description                     Qty     Unit Price     Amount",
        "1. EC2 Kubernetes Compute Nodes  4 x 250.00 = 1000.00",
        "2. S3 Object Storage Snapshots   2 x 100.00 = 200.00",
        "Subtotal: USD 1200.00",
        "Tax: USD 120.00",
        "Total: USD 1320.00",
      ],
    ])
  );

  // 2. Excel AP Control Ledger (.xlsx) — Cross-verifies PDF #01 (MATCH), PDF #03 (MISMATCH), and Scan #05 (MATCH)!
  await writeFile(
    path.join(outDir, "02-ap-control-ledger.xlsx"),
    createWorkbook([
      {
        name: "May_AP_Control",
        rows: [
          ["Invoice Number", "Invoice Date", "Supplier", "Customer", "Subtotal", "Tax", "Total", "Currency"],
          ["INV-2026-101", "2026-05-10", "Amazon Web Services", "Sterling Fintech Corp", 1200, 120, 1320, "USD"],
          ["INV-2026-102", "2026-05-12", "Apex Office Ergonomics", "Sterling Fintech Corp", 900, 90, 990, "USD"],
          ["INV-2026-104", "2026-05-14", "Metro Freight Logistics", "Sterling Fintech Corp", 600, 40, 640, "USD"],
        ],
      },
    ])
  );

  // 3. Overbilled Math-Error Digital PDF Invoice (triggers BOTH `total_mismatch` AND `PDF-Excel: mismatch` vs 02-ap-control-ledger.xlsx!)
  await writeFile(
    path.join(outDir, "03-overbilled-math-error-102.pdf"),
    createPdf([
      [
        "INVOICE",
        "Invoice Number: INV-2026-102",
        "Invoice Date: 2026-05-12",
        "Supplier: Apex Office Ergonomics",
        "Customer: Sterling Fintech Corp",
        "1. Sit-Stand Workstation Desks   3 x 300.00 = 900.00",
        "Subtotal: USD 900.00",
        "Tax: USD 90.00",
        "Total: USD 1050.00",
      ],
    ])
  );

  // 4. Duplicate PDF Invoice (triggers `PDF-PDF: duplicate` / `duplicate_invoice_candidate` against #01)
  await writeFile(
    path.join(outDir, "04-duplicate-cloud-invoice-101-copy.pdf"),
    createPdf([
      [
        "DUPLICATE SUBMISSION COPY",
        "Invoice Number: INV-2026-101",
        "Invoice Date: 2026-05-10",
        "Supplier: Amazon Web Services",
        "Customer: Sterling Fintech Corp",
        "1. EC2 Kubernetes Compute Nodes  4 x 250.00 = 1000.00",
        "2. S3 Object Storage Snapshots   2 x 100.00 = 200.00",
        "Subtotal: USD 1200.00",
        "Tax: USD 120.00",
        "Total: USD 1320.00",
      ],
    ])
  );

  // 5. Scanned PNG Freight Invoice (tests Sharp + Tesseract OCR + Cross-Verification match with Row 3 of 02-ap-control-ledger.xlsx!)
  const freightPng = renderScannedInvoicePng("FREIGHT TAX INVOICE", [
    "Invoice Number: INV-2026-104",
    "Invoice Date: 2026-05-14",
    "Supplier: Metro Freight Logistics",
    "Customer: Sterling Fintech Corp",
    "---",
    "1. Air Cargo Express Pallet   2 x 300.00 = 600.00",
    "---",
    "Subtotal: USD 600.00",
    "Tax: USD 40.00",
    "Total: USD 640.00",
  ]);
  await writeFile(path.join(outDir, "05-scanned-freight-invoice-104.png"), freightPng);

  // 6. Scanned JPEG Catering Receipt (tests JPG OCR + missing subtotal/customer review workflow)
  const receiptPng = renderScannedInvoicePng("HOSPITALITY PAYMENT RECEIPT", [
    "Receipt Number: RCPT-2026-105",
    "Invoice Date: 2026-05-15",
    "Supplier: Harborview Executive Catering",
    "Customer: Sterling Fintech Corp",
    "---",
    "1. Quarterly Board Luncheon   10 x 45.00 = 450.00",
    "---",
    "Subtotal: USD 450.00",
    "Tax: USD 36.00",
    "Total: USD 486.00",
  ]);
  const receiptJpg = await sharp(receiptPng).jpeg({ quality: 88 }).toBuffer();
  await writeFile(path.join(outDir, "06-scanned-catering-receipt-105.jpg"), receiptJpg);

  // 7. Scanned TIFF Utility Bill (tests TIFF normalization + OCR + semantic search for "electric power utility")
  const utilityPng = renderScannedInvoicePng("COMMERCIAL ELECTRICITY STATEMENT", [
    "Invoice Number: INV-2026-106",
    "Invoice Date: 2026-05-16",
    "Supplier: National Grid Power Utility",
    "Customer: Sterling Fintech Corp",
    "---",
    "1. Peak Grid Electricity kWh Usage   1 x 780.00 = 780.00",
    "---",
    "Subtotal: USD 780.00",
    "Tax: USD 39.00",
    "Total: USD 819.00",
  ]);
  const utilityTiff = await sharp(utilityPng).tiff({ compression: "lzw" }).toBuffer();
  await writeFile(path.join(outDir, "07-scanned-utility-bill-106.tiff"), utilityTiff);

  // 8. Multi-Column Excel Invoice (.xlsx) with Line Items & Right-Aligned Totals
  await writeFile(
    path.join(outDir, "08-multicolumn-hardware-invoice-201.xlsx"),
    createWorkbook([
      {
        name: "Invoice_201",
        rows: [
          ["Supplier", "Precision Hardware Ltd", "", "Invoice Number", "INV-2026-201"],
          ["Customer", "Sterling Fintech Corp", "", "Invoice Date", "2026-05-18"],
          ["", "", "", "Currency", "EUR"],
          ["Description", "Qty", "Unit Price", "Amount", ""],
          ["27-inch 4K Developer Monitors", 6, 350, 2100, ""],
          ["Thunderbolt Docking Stations", 6, 150, 900, ""],
          ["", "", "Subtotal", 3000, ""],
          ["", "", "Tax", 300, ""],
          ["", "", "Total", 3300, ""],
        ],
      },
    ])
  );

  // 9. Legacy Excel 97-2004 Workbook (.xls)
  await writeFile(
    path.join(outDir, "09-legacy-legal-retainer-301.xls"),
    createWorkbook(
      [
        {
          name: "Legal_Invoice",
          rows: [
            ["Invoice Number", "INV-2026-301"],
            ["Invoice Date", "2026-05-19"],
            ["Supplier", "Whitman & Cole Legal Counsel LLP"],
            ["Customer", "Sterling Fintech Corp"],
            ["Description", "Qty", "Unit Price", "Amount"],
            ["Regulatory Compliance Advisory Hours", 8, 325, 2600],
            ["Subtotal", 2600],
            ["Tax", 0],
            ["Total", 2600],
            ["Currency", "USD"],
          ],
        },
      ],
      "biff8"
    )
  );

  // 10. Horizontal CSV Export (.csv)
  await writeFile(
    path.join(outDir, "10-horizontal-saas-subscription-401.csv"),
    Buffer.from(
      "Invoice Number,Invoice Date,Supplier,Customer,Subtotal,Tax,Total,Currency\n" +
        "INV-2026-401,2026-05-20,Datadog Observability SaaS,Sterling Fintech Corp,1500.00,150.00,1650.00,USD\n",
      "utf8"
    )
  );

  // 11. 1,000-Page Consolidated PDF Statement (~360 KB — tests asynchronous 1,000-page progress bar & page-1000 summary extraction!)
  const thousandPages: string[][] = Array.from({ length: 1000 }, (_, i) => {
    if (i === 0) {
      return [
        "CONSOLIDATED ENTERPRISE TELECOM STATEMENT (1,000 PAGES)",
        "Invoice Number: INV-2026-1000PG",
        "Invoice Date: 2026-05-25",
        "Supplier: Global Fiber Telecom Carrier",
        "Customer: Sterling Fintech Corp",
        "Note: Detailed circuit logs follow on pages 2-999; Grand Summary on page 1000.",
      ];
    }
    if (i === 999) {
      return [
        "GRAND BILLING SUMMARY - PAGE 1000 OF 1000",
        "1. Dedicated Metro Fiber Circuits   20 x 1000.00 = 20000.00",
        "2. Global MPLS Failover Links       10 x 1500.00 = 15000.00",
        "Subtotal: USD 35000.00",
        "Tax: USD 3500.00",
        "Total: USD 38500.00",
      ];
    }
    return [
      `Page ${i + 1} of 1000 - Daily Circuit Telemetry Log`,
      `Node-${String(i + 1).padStart(4, "0")} uptime 99.999% - zero SLA credits triggered.`,
    ];
  });
  await writeFile(
    path.join(outDir, "11-large-1000page-statement.pdf"),
    createPdf(thousandPages)
  );

  // 12. Negative Test Sample: Corrupted PDF (in `negative-samples/` so batch upload of `sample-documents/*` succeeds cleanly!)
  await writeFile(
    path.join(negDir, "12-corrupted-broken-stream.pdf"),
    Buffer.from("%PDF-1.7\n1 0 obj << /Type /Catalog CORRUPTED_STREAM_NO_XREF", "utf8")
  );

  // Cheat-sheet README inside `sample-documents/`
  const guide = `# Sample Test Documents Guide

All files in this folder are synthetic business documents generated by \`npm run generate:samples\` for testing and recording your walkthrough at \`http://localhost:3000\`.

## Recommended Upload Order & Expected Outcomes

| File | Format | What It Tests & Expected Outcome |
|---|---|---|
| \`01-clean-cloud-invoice-101.pdf\` | Digital PDF | **Completed** — Extracts \`INV-2026-101\`, \`$1,320.00\`, and 2 EC2/S3 line items. Matches semantic query *"cloud server hosting"*. |
| \`02-ap-control-ledger.xlsx\` | Excel \`.xlsx\` (3-row AP Ledger) | **PDF–Excel Cross-Verification** — Verifies \`INV-2026-101\` (\`VERIFIED\`) and \`INV-2026-104\` (\`VERIFIED\`), and exposes a \`$60\` discrepancy on \`INV-2026-102\`. |
| \`03-overbilled-math-error-102.pdf\` | Digital PDF | **Needs Review** — Flags **both** \`total_mismatch\` (\`900 + 90 != 1050\`) **and** \`cross_pdf_excel_mismatch\` (\`1050\` vs Excel ledger's \`990\`). Perfect for testing **Save corrections** + **Resolve/Dismiss**! |
| \`04-duplicate-cloud-invoice-101-copy.pdf\` | Digital PDF | **Needs Review** — Flags \`duplicate_invoice_candidate\` (\`PDF–PDF: duplicate\`) against \`01\`. |
| \`05-scanned-freight-invoice-104.png\` | Scanned PNG | **OCR + Cross-Verification** — Runs \`sharp\` + \`tesseract.js\` OCR and cross-verifies (\`VERIFIED\`) against Row 3 of \`02-ap-control-ledger.xlsx\`. |
| \`06-scanned-catering-receipt-105.jpg\` | Scanned JPG | **OCR Receipt** — Extracts hospitality receipt \`RCPT-2026-105\` (\`$486.00\`). |
| \`07-scanned-utility-bill-106.tiff\` | Scanned TIFF | **TIFF Normalization + OCR** — Extracts electricity bill \`INV-2026-106\` (\`$819.00\`). Matches semantic query *"electric power utility"*. |
| \`08-multicolumn-hardware-invoice-201.xlsx\` | Multi-column \`.xlsx\` | **Completed** — Extracts right-aligned headers, 2 hardware line items, and \`EUR 3,300.00\` total. |
| \`09-legacy-legal-retainer-301.xls\` | Legacy \`.xls\` | **Completed** — Extracts legacy BIFF8 Excel legal invoice (\`$2,600.00\`). |
| \`10-horizontal-saas-subscription-401.csv\` | Horizontal \`.csv\` | **Completed** — Extracts header+row CSV export (\`INV-2026-401\`, \`$1,650.00\`). |
| \`11-large-1000page-statement.pdf\` | **1,000-Page PDF** | **Live Progress Bar & Scale** — Streams \`1 / 1000\` ... \`1000 / 1000 pages\` progress bar and extracts header from Page 1 + \`$38,500.00\` summary from Page 1,000! |
| \`negative-samples/12-corrupted-broken-stream.pdf\` | Corrupted PDF | **Failure Handling** — Accepts upload (valid \`%PDF-\` header) and cleanly marks job \`failed\` with \`CORRUPT_DOCUMENT\` in processing history. |
`;
  await writeFile(path.join(outDir, "README.md"), guide, "utf8");

  console.log(`Generated 12 sample test documents in ${outDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

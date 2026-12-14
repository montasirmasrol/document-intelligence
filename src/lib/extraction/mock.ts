import type {
  FieldEvidence,
  Invoice,
  InvoiceLineItem,
  LedgerRow,
} from "@/lib/documents/types";

export const emptyInvoice = (): Invoice => ({
  invoiceNumber: null,
  invoiceDate: null,
  supplierName: null,
  customerName: null,
  subtotal: null,
  taxAmount: null,
  totalAmount: null,
  currency: null,
  lineItems: [],
  overallConfidence: null,
  fieldEvidence: {},
  documentKind: "invoice",
  ledgerRows: [],
});

const CURRENCY_SYMBOLS: Record<string, string> = {
  $: "USD",
  "€": "EUR",
  "£": "GBP",
  "৳": "BDT",
};

const KNOWN_CURRENCIES = new Set([
  "USD", "EUR", "GBP", "BDT", "CAD", "AUD", "JPY", "CHF", "INR", "SGD", "AED", "CNY",
]);

const MONTHS: Record<string, string> = {
  jan: "01", january: "01",
  feb: "02", february: "02",
  mar: "03", march: "03",
  apr: "04", april: "04",
  may: "05",
  jun: "06", june: "06",
  jul: "07", july: "07",
  aug: "08", august: "08",
  sep: "09", sept: "09", september: "09",
  oct: "10", october: "10",
  nov: "11", november: "11",
  dec: "12", december: "12",
};

export function normalizeCalendarDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  let iso: string | null = null;

  const ymd = trimmed.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (ymd) {
    iso = `${ymd[1]}-${ymd[2].padStart(2, "0")}-${ymd[3].padStart(2, "0")}`;
  } else {
    const named = trimmed.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})$/);
    if (named) {
      const m = MONTHS[named[1].toLowerCase()];
      if (m) iso = `${named[3]}-${m}-${named[2].padStart(2, "0")}`;
    } else {
      const dmyNamed = trimmed.match(/^(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})$/);
      if (dmyNamed) {
        const m = MONTHS[dmyNamed[2].toLowerCase()];
        if (m) iso = `${dmyNamed[3]}-${m}-${dmyNamed[1].padStart(2, "0")}`;
      }
    }
  }

  if (!iso) return null;
  const parsed = new Date(`${iso}T00:00:00.000Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== iso) {
    return null;
  }
  return iso;
}

export function parseMoneyCell(
  raw: string | null | undefined
): { amount: number | null; currency: string | null } {
  if (!raw) return { amount: null, currency: null };
  const cleaned = raw.trim();
  if (!cleaned) return { amount: null, currency: null };

  let detectedCurrency: string | null = null;
  const codeMatch = cleaned.match(/\b([A-Z]{3})\b/i);
  if (codeMatch && KNOWN_CURRENCIES.has(codeMatch[1].toUpperCase())) {
    detectedCurrency = codeMatch[1].toUpperCase();
  } else {
    for (const [sym, code] of Object.entries(CURRENCY_SYMBOLS)) {
      if (cleaned.includes(sym)) {
        detectedCurrency = code;
        break;
      }
    }
  }

  const numMatch = cleaned.match(/(-?\d[\d,]*(?:\.\d{1,4})?)/);
  if (!numMatch) return { amount: null, currency: detectedCurrency };
  const value = Number(numMatch[1].replaceAll(",", ""));
  if (!Number.isFinite(value) || Math.abs(value) >= 1e14) {
    return { amount: null, currency: detectedCurrency };
  }
  return { amount: value, currency: detectedCurrency };
}

type HeaderFieldKey =
  | "invoiceNumber"
  | "invoiceDate"
  | "supplierName"
  | "customerName"
  | "subtotal"
  | "taxAmount"
  | "totalAmount"
  | "currency"
  | "description"
  | "quantity"
  | "unitPrice"
  | "lineAmount";

const HEADER_MATCHERS: [HeaderFieldKey, RegExp][] = [
  ["invoiceNumber", /^(?:invoice\s*(?:number|num|no|id|#)?|inv\s*(?:no|#)?|receipt\s*(?:number|no|#)|po\s*(?:number|no|#)|reference\s*(?:no|#))$/i],
  ["invoiceDate", /^(?:invoice\s*date|bill\s*date|receipt\s*date|date|issued?\s*date)$/i],
  ["supplierName", /^(?:supplier(?:\s*name)?|vendor(?:\s*name)?|merchant|seller|from|billed?\s*by)$/i],
  ["customerName", /^(?:customer(?:\s*name)?|client(?:\s*name)?|buyer|bill\s*to|billed?\s*to)$/i],
  ["subtotal", /^(?:sub\s*-?\s*total|net\s*amount|taxable\s*amount)$/i],
  ["taxAmount", /^(?:tax(?:\s*amount)?|vat(?:\s*amount)?|gst(?:\s*amount)?|sales\s*tax)$/i],
  ["currency", /^(?:currency|curr|ccy)$/i],
  ["quantity", /^(?:qty|quantity|hours|units)$/i],
  ["unitPrice", /^(?:unit\s*price|price|rate|unit\s*cost)$/i],
  ["description", /^(?:description|item(?:\s*description)?|product|service|particulars)$/i],
  ["totalAmount", /^(?:total(?:\s*amount)?|grand\s*total|amount\s*due|balance\s*due|invoice\s*total)$/i],
  ["lineAmount", /^(?:line\s*total|line\s*amount|ext(?:ended)?\s*(?:price|amount)|amount)$/i],
];

function classifyLabel(cell: string): HeaderFieldKey | null {
  const normalized = cell.replace(/[:#]+$/, "").trim();
  if (!normalized || normalized.length > 40) return null;
  // Special case: "Invoice" alone in a 2+ col header like "Invoice | Total"
  if (/^invoice$/i.test(normalized)) return "invoiceNumber";
  for (const [key, regex] of HEADER_MATCHERS) {
    if (regex.test(normalized)) return key;
  }
  return null;
}

function assignKeyValue(
  result: Invoice,
  key: HeaderFieldKey,
  rawValue: string,
  evidence?: FieldEvidence
) {
  const val = rawValue.trim();
  if (!val) return;
  // Never assign another bare header label as a value
  if (classifyLabel(val) !== null && !/\d/.test(val)) return;

  switch (key) {
    case "invoiceNumber": {
      const m = val.match(/^([A-Z0-9][A-Z0-9\-/_.]*)/i);
      if (m && !result.invoiceNumber) {
        result.invoiceNumber = m[1];
        if (evidence) result.fieldEvidence = { ...result.fieldEvidence, invoiceNumber: evidence };
      }
      break;
    }
    case "invoiceDate": {
      const d = normalizeCalendarDate(val);
      if (d && !result.invoiceDate) {
        result.invoiceDate = d;
        if (evidence) result.fieldEvidence = { ...result.fieldEvidence, invoiceDate: evidence };
      }
      break;
    }
    case "supplierName":
      if (!result.supplierName) {
        result.supplierName = val;
        if (evidence) result.fieldEvidence = { ...result.fieldEvidence, supplierName: evidence };
      }
      break;
    case "customerName":
      if (!result.customerName) {
        result.customerName = val;
        if (evidence) result.fieldEvidence = { ...result.fieldEvidence, customerName: evidence };
      }
      break;
    case "subtotal": {
      const parsed = parseMoneyCell(val);
      if (parsed.currency && !result.currency) result.currency = parsed.currency;
      if (parsed.amount !== null && result.subtotal === null) {
        result.subtotal = parsed.amount;
        if (evidence) result.fieldEvidence = { ...result.fieldEvidence, subtotal: evidence };
      }
      break;
    }
    case "taxAmount": {
      const parsed = parseMoneyCell(val);
      if (parsed.currency && !result.currency) result.currency = parsed.currency;
      if (parsed.amount !== null && result.taxAmount === null) {
        result.taxAmount = parsed.amount;
        if (evidence) result.fieldEvidence = { ...result.fieldEvidence, taxAmount: evidence };
      }
      break;
    }
    case "totalAmount":
    case "lineAmount": {
      if (key === "lineAmount") break;
      const parsed = parseMoneyCell(val);
      if (parsed.currency && !result.currency) result.currency = parsed.currency;
      if (parsed.amount !== null && result.totalAmount === null) {
        result.totalAmount = parsed.amount;
        if (evidence) result.fieldEvidence = { ...result.fieldEvidence, totalAmount: evidence };
      }
      break;
    }
    case "currency": {
      const c = val.toUpperCase();
      if (/^[A-Z]{3}$/.test(c)) {
        result.currency = c;
        if (evidence) result.fieldEvidence = { ...result.fieldEvidence, currency: evidence };
      }
      break;
    }
    default:
      break;
  }
}

function parseTabularSegments(text: string, result: Invoice): void {
  const lines = text.split(/\r?\n/);
  const pipeRows: { lineIndex: number; cells: string[] }[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].includes("|")) {
      pipeRows.push({
        lineIndex: i + 1,
        cells: lines[i].split("|").map((c) => c.trim()),
      });
    }
  }
  if (!pipeRows.length) return;

  // Pass 1: Detect horizontal invoice tables (Header row + 1..N invoice/ledger data rows)
  // and horizontal line-item sub-tables (Description | Qty | Unit Price | Amount)
  const consumedRows = new Set<number>();

  for (let r = 0; r < pipeRows.length; r++) {
    if (consumedRows.has(r)) continue;
    const row = pipeRows[r];
    const colMap = new Map<HeaderFieldKey, number>();
    let recognizedCols = 0;
    row.cells.forEach((cell, idx) => {
      const key = classifyLabel(cell);
      if (key && !colMap.has(key)) {
        colMap.set(key, idx);
        recognizedCols++;
      }
    });

    const nonEmptyCount = row.cells.filter((c) => c.length > 0).length;
    const isPureHeaderRow =
      nonEmptyCount >= 2 && recognizedCols >= 2 && recognizedCols / nonEmptyCount >= 0.75;

    // Case 1A: Horizontal invoice / ledger table (pure header row + 1..N invoice/ledger data rows)
    const hasInvoiceCol = colMap.has("invoiceNumber");
    const hasOtherInvoiceCol =
      colMap.has("totalAmount") ||
      colMap.has("lineAmount") ||
      colMap.has("subtotal") ||
      colMap.has("supplierName") ||
      colMap.has("invoiceDate");

    if (isPureHeaderRow && hasInvoiceCol && hasOtherInvoiceCol) {
      consumedRows.add(r);
      const ledgerRows: LedgerRow[] = [];

      for (let d = r + 1; d < pipeRows.length; d++) {
        const dataCells = pipeRows[d].cells;
        if (dataCells.every((c) => !c)) break;
        const invRaw = dataCells[colMap.get("invoiceNumber")!] ?? "";
        if (!invRaw || classifyLabel(invRaw) !== null) break;

        consumedRows.add(d);
        const totalColIdx = colMap.get("totalAmount") ?? colMap.get("lineAmount");
        const subParsed = colMap.has("subtotal")
          ? parseMoneyCell(dataCells[colMap.get("subtotal")!])
          : { amount: null, currency: null };
        const taxParsed = colMap.has("taxAmount")
          ? parseMoneyCell(dataCells[colMap.get("taxAmount")!])
          : { amount: null, currency: null };
        const totParsed =
          totalColIdx !== undefined
            ? parseMoneyCell(dataCells[totalColIdx])
            : { amount: null, currency: null };
        const ccyRaw = colMap.has("currency")
          ? (dataCells[colMap.get("currency")!] ?? "").trim().toUpperCase()
          : "";
        const rowCurrency = /^[A-Z]{3}$/.test(ccyRaw)
          ? ccyRaw
          : totParsed.currency ?? subParsed.currency ?? taxParsed.currency ?? null;

        const ledgerEntry: LedgerRow = {
          rowNumber: pipeRows[d].lineIndex,
          invoiceNumber: invRaw,
          invoiceDate: colMap.has("invoiceDate")
            ? normalizeCalendarDate(dataCells[colMap.get("invoiceDate")!])
            : null,
          supplierName: colMap.has("supplierName")
            ? dataCells[colMap.get("supplierName")!] || null
            : null,
          customerName: colMap.has("customerName")
            ? dataCells[colMap.get("customerName")!] || null
            : null,
          subtotal: subParsed.amount,
          taxAmount: taxParsed.amount,
          totalAmount: totParsed.amount,
          currency: rowCurrency,
        };
        ledgerRows.push(ledgerEntry);

        // If the horizontal table also includes line-item columns for the same invoice
        if (colMap.has("description")) {
          const desc = dataCells[colMap.get("description")!] || null;
          const qty = colMap.has("quantity")
            ? parseMoneyCell(dataCells[colMap.get("quantity")!]).amount
            : null;
          const unit = colMap.has("unitPrice")
            ? parseMoneyCell(dataCells[colMap.get("unitPrice")!]).amount
            : null;
          const amt = colMap.has("lineAmount")
            ? parseMoneyCell(dataCells[colMap.get("lineAmount")!]).amount
            : totParsed.amount;
          if (desc || amt !== null) {
            result.lineItems.push({
              description: desc,
              quantity: qty,
              unitPrice: unit,
              amount: amt,
              currency: rowCurrency,
              evidence: [{ row: pipeRows[d].lineIndex }],
            });
          }
        }
      }

      if (ledgerRows.length > 0) {
        result.ledgerRows = [...(result.ledgerRows ?? []), ...ledgerRows];
        const distinctInvoices = new Set(
          ledgerRows.map((x) => x.invoiceNumber.toLowerCase())
        );
        if (distinctInvoices.size > 1) {
          result.documentKind = "ledger";
        }
        const primary = ledgerRows[0];
        if (!result.invoiceNumber) result.invoiceNumber = primary.invoiceNumber;
        if (!result.invoiceDate && primary.invoiceDate) result.invoiceDate = primary.invoiceDate;
        if (!result.supplierName && primary.supplierName) result.supplierName = primary.supplierName;
        if (!result.customerName && primary.customerName) result.customerName = primary.customerName;
        if (result.subtotal === null && primary.subtotal !== null) result.subtotal = primary.subtotal;
        if (result.taxAmount === null && primary.taxAmount !== null) result.taxAmount = primary.taxAmount;
        if (result.totalAmount === null && primary.totalAmount !== null) {
          result.totalAmount = primary.totalAmount;
        }
        if (!result.currency && primary.currency) result.currency = primary.currency;
      }
      continue;
    }

    // Case 1B: Line-item sub-table (pure header row with description + (lineAmount | totalAmount | unitPrice | quantity))
    const hasDescCol = colMap.has("description");
    const amountColIdx = colMap.get("lineAmount") ?? colMap.get("totalAmount");
    if (
      isPureHeaderRow &&
      hasDescCol &&
      (amountColIdx !== undefined || colMap.has("unitPrice") || colMap.has("quantity"))
    ) {
      consumedRows.add(r);
      for (let d = r + 1; d < pipeRows.length; d++) {
        const dataCells = pipeRows[d].cells;
        if (dataCells.every((c) => !c)) break;
        // Stop when we reach summary rows like "| | Subtotal | 500.00"
        const hasSummaryLabel = dataCells.some((cell) => {
          const k = classifyLabel(cell);
          return k === "subtotal" || k === "taxAmount" || k === "totalAmount";
        });
        if (hasSummaryLabel) break;

        const desc = (dataCells[colMap.get("description")!] ?? "").trim();
        const qty = colMap.has("quantity")
          ? parseMoneyCell(dataCells[colMap.get("quantity")!]).amount
          : null;
        const unit = colMap.has("unitPrice")
          ? parseMoneyCell(dataCells[colMap.get("unitPrice")!]).amount
          : null;
        const amtParsed =
          amountColIdx !== undefined
            ? parseMoneyCell(dataCells[amountColIdx])
            : { amount: qty !== null && unit !== null ? Math.round(qty * unit * 10000) / 10000 : null, currency: null };

        if (!desc && amtParsed.amount === null) continue;
        consumedRows.add(d);
        if (amtParsed.currency && !result.currency) result.currency = amtParsed.currency;
        result.lineItems.push({
          description: desc || null,
          quantity: qty,
          unitPrice: unit,
          amount: amtParsed.amount,
          currency: amtParsed.currency ?? result.currency,
          evidence: [{ row: pipeRows[d].lineIndex }],
        });
      }
    }
  }

  // Pass 2: Scan remaining cells in every row for adjacent Key | Value pairs across any column position
  for (let r = 0; r < pipeRows.length; r++) {
    if (consumedRows.has(r)) continue;
    const { cells, lineIndex } = pipeRows[r];
    for (let c = 0; c < cells.length - 1; c++) {
      const key = classifyLabel(cells[c]);
      if (!key) continue;
      // Find next non-empty cell in the same row (allowing 1 blank merged cell gap)
      let valueCell = cells[c + 1];
      let step = 1;
      if (!valueCell && c + 2 < cells.length) {
        valueCell = cells[c + 2];
        step = 2;
      }
      if (valueCell) {
        assignKeyValue(result, key, valueCell, {
          row: lineIndex,
          snippet: `${cells[c]} | ${valueCell}`,
        });
        c += step;
      }
    }
  }
}

function parseProseLineItems(text: string): InvoiceLineItem[] {
  const items: InvoiceLineItem[] = [];
  const lines = text.split(/\r?\n/);
  let inItemsSection = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.includes("|")) continue;

    if (
      /\b(?:description|item)\b.*\b(?:qty|quantity|hours|rate|price|amount)\b/i.test(line)
    ) {
      inItemsSection = true;
      continue;
    }
    if (
      inItemsSection &&
      /^(?:sub\s*-?\s*total|tax|vat|gst|total|amount\s*due|balance\s*due|notes?|terms?)\b/i.test(
        line
      )
    ) {
      inItemsSection = false;
      continue;
    }

    // Match structured prose item line: e.g. "Cloud Compute   2   250.00   500.00" or "1. Consulting - 4 x $125.00 = $500.00"
    const multMatch = line.match(
      /^(?:\d+[.)]\s*)?(.+?)\s+(?:-\s+)?(\d+(?:\.\d+)?)\s*(?:x|@|\s{2,})\s*[$€£৳]?\s*(\d[\d,]*(?:\.\d{1,4})?)\s*(?:=|\s{2,})\s*[$€£৳]?\s*(\d[\d,]*(?:\.\d{1,4})?)$/i
    );
    if (multMatch) {
      const desc = multMatch[1].trim();
      const qty = Number(multMatch[2]);
      const unit = Number(multMatch[3].replaceAll(",", ""));
      const amt = Number(multMatch[4].replaceAll(",", ""));
      if (
        desc &&
        !/\b(?:subtotal|tax|total|invoice)\b/i.test(desc) &&
        Number.isFinite(qty) &&
        Number.isFinite(unit) &&
        Number.isFinite(amt)
      ) {
        items.push({
          description: desc,
          quantity: qty,
          unitPrice: unit,
          amount: amt,
        });
        continue;
      }
    }

    if (inItemsSection) {
      const simpleRow = line.match(
        /^(.+?)\s{2,}(\d+(?:\.\d+)?)\s+[$€£৳]?\s*(\d[\d,]*(?:\.\d{1,4})?)\s+[$€£৳]?\s*(\d[\d,]*(?:\.\d{1,4})?)$/
      );
      if (simpleRow) {
        items.push({
          description: simpleRow[1].trim(),
          quantity: Number(simpleRow[2]),
          unitPrice: Number(simpleRow[3].replaceAll(",", "")),
          amount: Number(simpleRow[4].replaceAll(",", "")),
        });
      }
    }
  }
  return items;
}

const ADJACENT_LABEL_BOUNDARY =
  "(?=\\s+(?:invoice\\s*(?:no|number|date|#)|inv\\s*#|receipt\\s*(?:no|number|#)|po\\s*(?:no|number|#)|date|customer|bill\\s*to|supplier|vendor|subtotal|sub-total|tax|vat|gst|total|grand\\s*total|amount\\s*due|balance\\s*due|currency)\\s*[:#]|\\r?\\n|\\||$)";

// Deterministic local extractor: handles tabular CSV/XLSX (vertical, multi-column, horizontal tables,
// and multi-row ledgers) as well as multi-line and single-line PDF/OCR prose without inventing values.
export function extractInvoice(text: string): Invoice {
  const result = emptyInvoice();
  if (!text || !text.trim()) return result;

  if (/\breceipt\b/i.test(text) && !/\binvoice\b/i.test(text)) {
    result.documentKind = "receipt";
  } else if (/\bpurchase\s+order\b/i.test(text) && !/\binvoice\b/i.test(text)) {
    result.documentKind = "purchase_order";
  }

  // 1. Parse pipe-delimited spreadsheet/CSV segments first
  parseTabularSegments(text, result);

  // 2. Fill any remaining fields from labeled prose (PDF / OCR / plain text)
  if (!result.invoiceNumber) {
    const invMatch = text.match(
      /\b(?:invoice\s*(?:(?:number|num|no)\b|#)|inv\s*(?:no\b|#)|receipt\s*(?:(?:number|no)\b|#))\s*[:#-]?\s*([A-Z0-9][A-Z0-9\-/_.]{0,60})/i
    );
    if (invMatch && classifyLabel(invMatch[1]) === null) {
      result.invoiceNumber = invMatch[1].trim();
    }
  }

  if (!result.supplierName) {
    const supMatch = text.match(
      new RegExp(`\\b(?:supplier|vendor|merchant|billed\\s*by)\\s*:\\s*([^\\n|]+?)${ADJACENT_LABEL_BOUNDARY}`, "i")
    ) ?? text.match(
      new RegExp(`(?:^|\\n)\\s*from\\s*:\\s*([^\\n|]+?)${ADJACENT_LABEL_BOUNDARY}`, "i")
    );
    if (supMatch && classifyLabel(supMatch[1]) === null) {
      result.supplierName = supMatch[1].trim() || null;
    }
  }

  if (!result.customerName) {
    const custMatch = text.match(
      new RegExp(`\\b(?:customer|client|bill\\s*to|billed\\s*to)\\s*:\\s*([^\\n|]+?)${ADJACENT_LABEL_BOUNDARY}`, "i")
    );
    if (custMatch && classifyLabel(custMatch[1]) === null) {
      result.customerName = custMatch[1].trim() || null;
    }
  }

  if (!result.invoiceDate) {
    const dateMatch = text.match(
      /\b(?:invoice\s*date|receipt\s*date|bill\s*date|date)\s*:\s*(\d{4}[-/]\d{1,2}[-/]\d{1,2}|[A-Za-z]{3,9}\.?\s+\d{1,2},?\s+\d{4}|\d{1,2}\s+[A-Za-z]{3,9}\.?,?\s+\d{4})\b/i
    );
    if (dateMatch) {
      result.invoiceDate = normalizeCalendarDate(dateMatch[1]);
    }
  }

  const proseAmount = (labelPattern: string): number | null => {
    const match = text.match(
      new RegExp(
        `\\b(?:${labelPattern})\\s*:\\s*(?:([A-Z]{3})\\s*)?([$€£৳]|[^\\w\\d\\s|])?\\s*(-?\\d[\\d,]*(?:\\.\\d{1,4})?)`,
        "i"
      )
    );
    if (!match) return null;
    if (match[1] && KNOWN_CURRENCIES.has(match[1].toUpperCase()) && !result.currency) {
      result.currency = match[1].toUpperCase();
    } else if (match[2] && CURRENCY_SYMBOLS[match[2]] && !result.currency) {
      result.currency = CURRENCY_SYMBOLS[match[2]];
    }
    const parsed = Number(match[3].replaceAll(",", ""));
    return Number.isFinite(parsed) && Math.abs(parsed) < 1e14 ? parsed : null;
  };

  if (result.subtotal === null) result.subtotal = proseAmount("sub\\s*-?\\s*total|net\\s*amount");
  if (result.taxAmount === null) result.taxAmount = proseAmount("tax(?:\\s*amount)?|vat|gst");
  if (result.totalAmount === null) {
    result.totalAmount = proseAmount("grand\\s*total|total\\s*amount|amount\\s*due|balance\\s*due|total");
  }

  if (!result.currency) {
    const explicitCurrency = text.match(/\bcurrency\s*:\s*([A-Z]{3})\b/i);
    if (explicitCurrency) {
      result.currency = explicitCurrency[1].toUpperCase();
    } else {
      const contextualCurrency = text.match(
        /\b(USD|EUR|GBP|BDT|CAD|AUD|JPY|CHF|INR|SGD)\s*[$€£৳]?\s*-?\d[\d,]*(?:\.\d{1,4})?\b/i
      ) ?? text.match(
        /-?\d[\d,]*(?:\.\d{1,4})?\s*(USD|EUR|GBP|BDT|CAD|AUD|JPY|CHF|INR|SGD)\b/i
      );
      if (contextualCurrency) {
        result.currency = contextualCurrency[1].toUpperCase();
      }
    }
  }

  if (result.lineItems.length === 0) {
    result.lineItems = parseProseLineItems(text);
  }

  const populatedCount = [
    result.invoiceNumber,
    result.invoiceDate,
    result.supplierName,
    result.totalAmount,
  ].filter((v) => v !== null && v !== "").length;
  result.overallConfidence = populatedCount === 0 ? 0.2 : Math.min(0.95, 0.45 + populatedCount * 0.125);

  return result;
}

export interface ExtractionProvider {
  readonly name: string;
  readonly model: string | null;
  extract(text: string): Promise<Invoice>;
}

export const mockExtractionProvider: ExtractionProvider = {
  name: "mock",
  model: "deterministic-v2",
  async extract(text) {
    return extractInvoice(text);
  },
};

export { getExtractionProvider } from "./index";


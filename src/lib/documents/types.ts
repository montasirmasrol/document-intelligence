export type FieldEvidence = {
  page?: number;
  sheet?: string;
  row?: number;
  snippet?: string;
  confidence?: number | null;
};

export type InvoiceLineItem = {
  description: string | null;
  quantity: number | null;
  unitPrice: number | null;
  amount: number | null;
  taxAmount?: number | null;
  currency?: string | null;
  confidence?: number | null;
  evidence?: FieldEvidence[];
};

export type LedgerRow = {
  rowNumber: number;
  sheetName?: string | null;
  invoiceNumber: string;
  invoiceDate: string | null;
  supplierName: string | null;
  customerName: string | null;
  subtotal: number | null;
  taxAmount: number | null;
  totalAmount: number | null;
  currency: string | null;
};

export type Invoice = {
  invoiceNumber: string | null;
  invoiceDate: string | null;
  supplierName: string | null;
  customerName: string | null;
  subtotal: number | null;
  taxAmount: number | null;
  totalAmount: number | null;
  currency: string | null;
  lineItems: InvoiceLineItem[];
  overallConfidence?: number | null;
  fieldEvidence?: Partial<Record<string, FieldEvidence>>;
  documentKind?: "invoice" | "receipt" | "purchase_order" | "ledger" | "unknown";
  ledgerRows?: LedgerRow[];
};

export type ParsedSegment = {
  number: number;
  text: string;
  source: string;
  metadata?: Record<string, unknown>;
};

export type ParseOptions = {
  skipPages?: Set<number>;
  onProgressTotal?: (total: number) => Promise<void> | void;
};

export type DocumentErrorCode =
  | "CORRUPT_DOCUMENT"
  | "ENCRYPTED_DOCUMENT"
  | "ARCHIVE_BOMB_DETECTED"
  | "PAGE_LIMIT_EXCEEDED"
  | "SHEET_LIMIT_EXCEEDED"
  | "ROW_LIMIT_EXCEEDED"
  | "EMPTY_DOCUMENT"
  | "UNSUPPORTED_TYPE";

export function createDocumentError(
  message: string,
  code: DocumentErrorCode,
  status = 422
): Error & { code: DocumentErrorCode; status: number } {
  return Object.assign(new Error(message), { code, status });
}

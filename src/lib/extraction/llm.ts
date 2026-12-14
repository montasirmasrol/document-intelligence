import { z } from "zod";
import type { FieldEvidence, Invoice } from "@/lib/documents/types";
import {
  emptyInvoice,
  extractInvoice,
  normalizeCalendarDate,
  type ExtractionProvider,
} from "./mock";
import {
  buildExtractionUserPrompt,
  INVOICE_EXTRACTION_SYSTEM_PROMPT,
} from "./prompts";

const SYMBOL_TO_ISO: Record<string, string> = {
  $: "USD",
  US$: "USD",
  "€": "EUR",
  "£": "GBP",
  "৳": "BDT",
};

function normalizeConfidence(v: unknown): number | null {
  if (typeof v === "string" && v.trim() !== "") {
    const parsed = Number(v.replace("%", "").trim());
    if (Number.isFinite(parsed)) v = parsed;
  }
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  const scaled = v > 1 && v <= 100 ? v / 100 : v;
  return Math.min(1, Math.max(0, scaled));
}

function normalizeCurrencyCode(v: string | null): string | null {
  if (!v) return null;
  const trimmed = v.trim().toUpperCase();
  if (SYMBOL_TO_ISO[trimmed]) return SYMBOL_TO_ISO[trimmed];
  return /^[A-Z]{3}$/.test(trimmed) ? trimmed : null;
}

const nullableFiniteNumber = z
  .union([z.number(), z.string(), z.null()])
  .optional()
  .transform((val) => {
    if (val === null || val === undefined || val === "") return null;
    const cleaned =
      typeof val === "number"
        ? String(val)
        : String(val)
            .replace(/[$€£৳,\s]/g, "")
            .trim();
    const n = Number(cleaned);
    return Number.isFinite(n) && Math.abs(n) < 1e14 ? n : null;
  });

const nullableShortString = z
  .union([z.string(), z.number(), z.null()])
  .optional()
  .transform((val) => {
    if (val === null || val === undefined) return null;
    const trimmed = String(val).trim();
    return trimmed ? trimmed.slice(0, 500) : null;
  });

function coerceFieldEvidence(raw: unknown): Partial<Record<string, FieldEvidence>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Partial<Record<string, FieldEvidence>> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === null || value === undefined) continue;
    if (typeof value === "string") {
      const snippet = value.trim().slice(0, 500);
      if (snippet) result[key] = { snippet };
      continue;
    }
    if (typeof value === "object" && !Array.isArray(value)) {
      const obj = value as Record<string, unknown>;
      const ev: FieldEvidence = {};
      if (typeof obj.page === "number" && Number.isInteger(obj.page) && obj.page > 0) {
        ev.page = obj.page;
      }
      if (typeof obj.row === "number" && Number.isInteger(obj.row) && obj.row > 0) {
        ev.row = obj.row;
      }
      if (typeof obj.sheet === "string" && obj.sheet.trim()) {
        ev.sheet = obj.sheet.trim().slice(0, 200);
      }
      if (typeof obj.snippet === "string" && obj.snippet.trim()) {
        ev.snippet = obj.snippet.trim().slice(0, 500);
      }
      const conf = normalizeConfidence(obj.confidence);
      if (conf !== null) ev.confidence = conf;
      if (Object.keys(ev).length > 0) result[key] = ev;
    }
  }
  return result;
}

function coerceDocumentKind(
  raw: unknown
): "invoice" | "receipt" | "purchase_order" | "ledger" | "unknown" {
  if (typeof raw !== "string") return "invoice";
  const norm = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (norm === "invoice" || norm === "bill" || norm === "credit_note") return "invoice";
  if (norm === "receipt") return "receipt";
  if (norm === "purchase_order" || norm === "po") return "purchase_order";
  if (norm === "ledger" || norm === "statement" || norm === "schedule") return "ledger";
  return "unknown";
}

const lineItemSchema = z.object({
  description: nullableShortString,
  quantity: nullableFiniteNumber,
  unitPrice: nullableFiniteNumber,
  amount: nullableFiniteNumber,
  taxAmount: nullableFiniteNumber,
  currency: nullableShortString.transform((v) => normalizeCurrencyCode(v)),
  confidence: z.unknown().optional().transform((v) => normalizeConfidence(v)),
});

export const llmInvoiceOutputSchema = z.object({
  invoiceNumber: nullableShortString,
  invoiceDate: nullableShortString.transform((v) => normalizeCalendarDate(v)),
  supplierName: nullableShortString,
  customerName: nullableShortString,
  subtotal: nullableFiniteNumber,
  taxAmount: nullableFiniteNumber,
  totalAmount: nullableFiniteNumber,
  currency: nullableShortString.transform((v) => normalizeCurrencyCode(v)),
  overallConfidence: z.unknown().optional().transform((v) => normalizeConfidence(v)),
  documentKind: z.unknown().optional().transform((v) => coerceDocumentKind(v)),
  lineItems: z
    .preprocess((val) => (Array.isArray(val) ? val : []), z.array(lineItemSchema))
    .default([]),
  fieldEvidence: z.unknown().optional().transform((v) => coerceFieldEvidence(v)),
});

export function parseAndValidateLlmJson(
  rawJsonText: string,
  sourceTextForLedger?: string
): Invoice {
  const cleaned = rawJsonText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(cleaned);
  } catch {
    throw Object.assign(new Error("LLM returned malformed non-JSON output"), {
      code: "LLM_INVALID_JSON",
    });
  }

  const checked = llmInvoiceOutputSchema.safeParse(parsedUnknown);
  if (!checked.success) {
    throw Object.assign(
      new Error(
        `LLM response failed invoice schema validation: ${
          checked.error.issues[0]?.message ?? "invalid schema"
        }`
      ),
      { code: "LLM_SCHEMA_VALIDATION_FAILED" }
    );
  }

  const base = emptyInvoice();
  const data = checked.data;

  // Preserve deterministic ledger rows if source document is a multi-row spreadsheet
  const deterministic = sourceTextForLedger ? extractInvoice(sourceTextForLedger) : null;

  return {
    ...base,
    invoiceNumber: data.invoiceNumber,
    invoiceDate: data.invoiceDate,
    supplierName: data.supplierName,
    customerName: data.customerName,
    subtotal: data.subtotal,
    taxAmount: data.taxAmount,
    totalAmount: data.totalAmount,
    currency: data.currency,
    overallConfidence: data.overallConfidence ?? 0.85,
    documentKind:
      deterministic?.documentKind === "ledger" ? "ledger" : data.documentKind,
    lineItems: data.lineItems
      .map((li) => ({
        description: li.description,
        quantity: li.quantity,
        unitPrice: li.unitPrice,
        amount: li.amount,
        taxAmount: li.taxAmount ?? null,
        currency: li.currency ?? data.currency,
        confidence: li.confidence ?? null,
      }))
      .filter(
        (li) =>
          li.description !== null ||
          li.quantity !== null ||
          li.unitPrice !== null ||
          li.amount !== null
      ),
    fieldEvidence: data.fieldEvidence,
    ledgerRows: deterministic?.ledgerRows ?? [],
  };
}

export class GeminiExtractionProvider implements ExtractionProvider {
  readonly name = "gemini";
  readonly model: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;

  constructor(options?: { apiKey?: string; model?: string; timeoutMs?: number }) {
    const key =
      options?.apiKey ??
      process.env.GEMINI_API_KEY ??
      process.env.LLM_API_KEY ??
      "";
    if (!key) {
      throw Object.assign(
        new Error("Missing GEMINI_API_KEY (or LLM_API_KEY) in environment for LLM_PROVIDER=gemini"),
        { code: "MISSING_LLM_API_KEY" }
      );
    }
    this.apiKey = key;
    this.model = options?.model ?? process.env.LLM_MODEL ?? "gemini-2.5-flash";
    this.timeoutMs = options?.timeoutMs ?? Number(process.env.LLM_TIMEOUT_MS ?? 45_000);
  }

  async extract(text: string): Promise<Invoice> {
    if (!text.trim()) return emptyInvoice();
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      this.model
    )}:generateContent?key=${encodeURIComponent(this.apiKey)}`;

    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(this.timeoutMs),
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: INVOICE_EXTRACTION_SYSTEM_PROMPT }],
        },
        contents: [
          {
            role: "user",
            parts: [{ text: buildExtractionUserPrompt(text) }],
          },
        ],
        generationConfig: {
          temperature: 0,
          responseMimeType: "application/json",
        },
      }),
    });

    if (!response.ok) {
      const status = response.status;
      const errBody = (await response.json().catch(() => null)) as {
        error?: { message?: string; status?: string };
      } | null;
      const detail = errBody?.error?.message ? `: ${errBody.error.message.slice(0, 200)}` : "";
      const retryable = status === 429 || status >= 500;
      throw Object.assign(
        new Error(`Gemini extraction request failed with HTTP ${status}${detail}`),
        { code: retryable ? "ETIMEDOUT" : "LLM_PROVIDER_ERROR" }
      );
    }

    const payload = (await response.json()) as {
      candidates?: { content?: { parts?: { text?: string }[] } }[];
    };
    const rawText = payload.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
    if (!rawText) {
      throw Object.assign(new Error("Gemini returned an empty extraction candidate"), {
        code: "LLM_EMPTY_RESPONSE",
      });
    }
    return parseAndValidateLlmJson(rawText, text);
  }
}

export class OpenAIExtractionProvider implements ExtractionProvider {
  readonly name = "openai";
  readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(options?: {
    apiKey?: string;
    model?: string;
    baseUrl?: string;
    timeoutMs?: number;
  }) {
    const key =
      options?.apiKey ??
      process.env.OPENAI_API_KEY ??
      process.env.LLM_API_KEY ??
      "";
    if (!key) {
      throw Object.assign(
        new Error("Missing OPENAI_API_KEY (or LLM_API_KEY) in environment for LLM_PROVIDER=openai"),
        { code: "MISSING_LLM_API_KEY" }
      );
    }
    this.apiKey = key;
    this.model = options?.model ?? process.env.LLM_MODEL ?? "gpt-4o-mini";
    this.baseUrl = (
      options?.baseUrl ??
      process.env.OPENAI_BASE_URL ??
      "https://api.openai.com/v1"
    ).replace(/\/+$/, "");
    this.timeoutMs = options?.timeoutMs ?? Number(process.env.LLM_TIMEOUT_MS ?? 45_000);
  }

  async extract(text: string): Promise<Invoice> {
    if (!text.trim()) return emptyInvoice();
    const isReasoningModel = /^(o\d|gpt-5)/i.test(this.model);

    const response = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      signal: AbortSignal.timeout(this.timeoutMs),
      body: JSON.stringify({
        model: this.model,
        ...(isReasoningModel ? {} : { temperature: 0 }),
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content:
              INVOICE_EXTRACTION_SYSTEM_PROMPT +
              '\nOutput JSON shape: {"invoiceNumber": string|null, "invoiceDate": "YYYY-MM-DD"|null, "supplierName": string|null, "customerName": string|null, "subtotal": number|null, "taxAmount": number|null, "totalAmount": number|null, "currency": "USD"|string|null, "overallConfidence": number, "documentKind": "invoice"|"receipt"|"purchase_order"|"ledger"|"unknown", "lineItems": [{"description": string|null, "quantity": number|null, "unitPrice": number|null, "amount": number|null}], "fieldEvidence": {"invoiceNumber": {"page": 1, "snippet": "..."}}}.',
          },
          { role: "user", content: buildExtractionUserPrompt(text) },
        ],
      }),
    });

    if (!response.ok) {
      const status = response.status;
      const errBody = (await response.json().catch(() => null)) as {
        error?: { message?: string; code?: string; type?: string };
      } | null;
      const apiCode = errBody?.error?.code ?? "";
      const detail = errBody?.error?.message ? `: ${errBody.error.message.slice(0, 220)}` : "";
      const isPermanentQuota = apiCode === "insufficient_quota" || apiCode === "invalid_api_key";
      const retryable = !isPermanentQuota && (status === 429 || status >= 500);
      throw Object.assign(
        new Error(
          `OpenAI extraction request failed with HTTP ${status}${
            apiCode ? ` (${apiCode})` : ""
          }${detail}`
        ),
        { code: retryable ? "ETIMEDOUT" : "LLM_PROVIDER_ERROR" }
      );
    }

    const payload = (await response.json()) as {
      choices?: { message?: { content?: string } }[];
    };
    const rawText = payload.choices?.[0]?.message?.content ?? "";
    if (!rawText) {
      throw Object.assign(new Error("OpenAI returned an empty extraction response"), {
        code: "LLM_EMPTY_RESPONSE",
      });
    }
    return parseAndValidateLlmJson(rawText, text);
  }
}

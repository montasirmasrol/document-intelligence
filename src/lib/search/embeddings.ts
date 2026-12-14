import type { PoolClient } from "pg";
import type { Invoice } from "@/lib/documents/types";

export interface EmbeddingProvider {
  readonly name: string;
  readonly model: string;
  readonly dimensions: number;
  embed(text: string): Promise<number[]>;
}

export function l2Normalize(vec: number[]): number[] {
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) normSq += vec[i] * vec[i];
  if (normSq <= 1e-12) return vec;
  const inv = 1 / Math.sqrt(normSq);
  return vec.map((v) => Math.round(v * inv * 1e6) / 1e6);
}

export function cosineSimilarity(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  if (magA <= 1e-12 || magB <= 1e-12) return 0;
  return dot / (Math.sqrt(magA) * Math.sqrt(magB));
}

// 32 curated enterprise/financial concept clusters enabling genuine semantic concept matching
// (e.g., "cloud server hosting" <-> "AWS EC2 compute instance") even offline without API keys.
const SEMANTIC_CLUSTERS: string[][] = [
  ["cloud", "hosting", "server", "compute", "aws", "ec2", "s3", "azure", "gcp", "infrastructure", "vps", "kubernetes", "cluster", "datacenter"],
  ["software", "saas", "subscription", "license", "seat", "renewal", "enterprise", "plan", "app", "platform", "api"],
  ["utility", "utilities", "electricity", "electric", "power", "energy", "kwh", "grid", "water", "gas", "sewage"],
  ["telecom", "internet", "broadband", "fiber", "mobile", "phone", "cellular", "bandwidth", "network"],
  ["logistics", "shipping", "freight", "cargo", "courier", "delivery", "dhl", "fedex", "ups", "shipment", "postage", "customs"],
  ["consulting", "advisory", "consultant", "professional", "strategy", "retainer", "hours", "engagement"],
  ["legal", "law", "attorney", "counsel", "litigation", "compliance", "contract", "notary", "regulatory"],
  ["accounting", "audit", "bookkeeping", "taxation", "cpa", "payroll", "financial", "ledger", "reconciliation"],
  ["hardware", "laptop", "notebook", "computer", "workstation", "monitor", "display", "keyboard", "device", "equipment", "peripherals"],
  ["office", "supplies", "stationery", "paper", "printer", "toner", "ink", "furniture", "desk", "chair", "ergonomic"],
  ["travel", "flight", "airfare", "airline", "hotel", "lodging", "accommodation", "taxi", "ride", "mileage", "rental"],
  ["dining", "meal", "catering", "restaurant", "food", "beverage", "lunch", "dinner", "hospitality", "coffee", "receipt"],
  ["marketing", "advertising", "campaign", "ads", "sponsorship", "media", "seo", "branding", "creative", "design"],
  ["maintenance", "repair", "janitorial", "cleaning", "HVAC", "plumbing", "facility", "building", "security"],
  ["rent", "lease", "property", "real", "estate", "coworking", "tenant", "landlord", "premises"],
  ["insurance", "policy", "premium", "coverage", "liability", "indemnity", "underwriting", "claim"],
  ["medical", "health", "healthcare", "clinic", "dental", "pharmacy", "wellness", "benefit"],
  ["training", "workshop", "course", "education", "seminar", "certification", "conference", "ticket"],
  ["manufacturing", "raw", "materials", "components", "assembly", "fabrication", "industrial", "parts", "inventory"],
  ["packaging", "boxes", "cartons", "pallets", "labels", "wrapping", "warehouse", "storage", "fulfillment"],
  ["invoice", "bill", "statement", "payable", "receivable", "remittance", "voucher", "charge"],
  ["receipt", "paid", "payment", "transaction", "card", "visa", "mastercard", "wire", "ach", "transfer"],
  ["purchase", "order", "requisition", "procurement", "po", "quote", "quotation", "estimate"],
  ["tax", "vat", "gst", "withholding", "duty", "tariff", "excise", "levy"],
  ["discount", "rebate", "credit", "refund", "adjustment", "deduction", "waiver", "allowance"],
  ["overdue", "late", "penalty", "interest", "delinquent", "past", "due", "arrears", "urgent"],
  ["monthly", "annual", "yearly", "quarterly", "recurring", "period", "billing", "cycle"],
  ["construction", "contractor", "engineering", "architect", "renovation", "site", "labor"],
  ["banking", "fee", "commission", "merchant", "processing", "settlement", "fx", "exchange", "currency"],
  ["research", "laboratory", "testing", "analysis", "scientific", "prototype", "experiment"],
  ["hr", "recruiting", "staffing", "talent", "placement", "headhunter", "onboarding", "agency"],
  ["error", "mismatch", "discrepancy", "duplicate", "review", "invalid", "missing", "variance"],
];

const TOKEN_TO_CLUSTERS = new Map<string, number[]>();
SEMANTIC_CLUSTERS.forEach((words, clusterIdx) => {
  for (const w of words) {
    const stem = simpleStem(w.toLowerCase());
    const list = TOKEN_TO_CLUSTERS.get(stem) ?? [];
    if (!list.includes(clusterIdx)) list.push(clusterIdx);
    TOKEN_TO_CLUSTERS.set(stem, list);
  }
});

const STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "are", "was", "were",
  "have", "has", "had", "not", "but", "you", "your", "our", "all", "any", "can",
  "into", "per", "inc", "llc", "ltd", "corp",
]);

function simpleStem(word: string): string {
  if (word.length <= 3) return word;
  return word
    .replace(/ies$/, "y")
    .replace(/(?:ing|ed|es|s)$/, (suffix) => (word.length - suffix.length >= 3 ? "" : suffix));
}

function fnv1a(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function normalizeOcrToken(token: string): string {
  // Normalize common OCR digit-inside-word confusions (e.g. "metr0" -> "metro", "fr3ight" -> "freight", "inv0ice" -> "invoice")
  if (/[a-z]/.test(token) && /\d/.test(token) && !/^\d+$/.test(token) && !/^inv\d/i.test(token)) {
    return token
      .replace(/0/g, "o")
      .replace(/3/g, "e")
      .replace(/1/g, "i")
      .replace(/5/g, "s");
  }
  return token;
}

export class LocalSemanticEmbeddingProvider implements EmbeddingProvider {
  readonly name = "local";
  readonly model = "semantic-concept-hash-256";
  readonly dimensions = 256;

  async embed(text: string): Promise<number[]> {
    const vec = new Array<number>(this.dimensions).fill(0);
    const cleaned = text.toLowerCase().replace(/[^a-z0-9\s]/g, " ");
    const rawTokens = cleaned.split(/\s+/).filter((t) => t.length >= 2 && !STOPWORDS.has(t));

    if (!rawTokens.length) return vec;

    const clusterDims = SEMANTIC_CLUSTERS.length; // dims 0..31: semantic concept clusters
    const wordOffset = clusterDims; // dims 32..143: hashed word stems & bigrams (112 dims)
    const wordDims = 112;
    const ngramOffset = wordOffset + wordDims; // dims 144..255: character 3-grams for OCR/typo resilience (112 dims)
    const ngramDims = this.dimensions - ngramOffset;

    const stems: string[] = [];
    for (const rawToken of rawTokens) {
      const token = normalizeOcrToken(rawToken);
      const stem = simpleStem(token);
      stems.push(stem);

      // 1. Activate semantic concept cluster dimensions (high weight for conceptual recall)
      const clusters = TOKEN_TO_CLUSTERS.get(stem) ?? TOKEN_TO_CLUSTERS.get(token);
      if (clusters) {
        for (const cIdx of clusters) {
          vec[cIdx] += 2.2;
        }
      }

      // 2. Signed feature hashing on word stem (isolated from char n-gram subspace)
      const h = fnv1a(`w:${stem}`);
      const bucket = wordOffset + (h % wordDims);
      const sign = (h & 0x10000) === 0 ? 1 : -1;
      vec[bucket] += sign * 1.1;

      // 3. Character 3-grams in dedicated subspace for OCR typo resilience (e.g. "suplier" / "logistcs")
      if (token.length >= 3) {
        const padded = `^${token}$`;
        for (let i = 0; i <= padded.length - 3; i++) {
          const trigram = padded.slice(i, i + 3);
          const th = fnv1a(`g:${trigram}`);
          const tBucket = ngramOffset + (th % ngramDims);
          const tSign = (th & 0x10000) === 0 ? 1 : -1;
          vec[tBucket] += tSign * 0.45;
        }
      }
    }

    // 4. Word bigrams for phrase specificity
    for (let i = 0; i < stems.length - 1; i++) {
      const bh = fnv1a(`b:${stems[i]}_${stems[i + 1]}`);
      const bBucket = wordOffset + (bh % wordDims);
      const bSign = (bh & 0x10000) === 0 ? 1 : -1;
      vec[bBucket] += bSign * 0.6;
    }

    return l2Normalize(vec);
  }
}

export class GeminiEmbeddingProvider implements EmbeddingProvider {
  readonly name = "gemini";
  readonly model: string;
  readonly dimensions = 768;
  private readonly apiKey: string;

  constructor(options?: { apiKey?: string; model?: string }) {
    const key =
      options?.apiKey ??
      process.env.GEMINI_API_KEY ??
      process.env.LLM_API_KEY ??
      "";
    if (!key) {
      throw new Error("Missing GEMINI_API_KEY for EMBEDDING_PROVIDER=gemini");
    }
    this.apiKey = key;
    this.model = options?.model ?? process.env.EMBEDDING_MODEL ?? "text-embedding-004";
  }

  async embed(text: string): Promise<number[]> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      this.model
    )}:embedContent?key=${encodeURIComponent(this.apiKey)}`;
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(20_000),
      body: JSON.stringify({
        content: { parts: [{ text: text.slice(0, 8000) }] },
      }),
    });
    if (!response.ok) {
      throw new Error(`Gemini embedding request failed with HTTP ${response.status}`);
    }
    const data = (await response.json()) as { embedding?: { values?: number[] } };
    const values = data.embedding?.values;
    if (!Array.isArray(values) || !values.length) {
      throw new Error("Gemini returned empty embedding vector");
    }
    return l2Normalize(values);
  }
}

export class OpenAIEmbeddingProvider implements EmbeddingProvider {
  readonly name = "openai";
  readonly model: string;
  readonly dimensions = 1536;
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(options?: { apiKey?: string; model?: string; baseUrl?: string }) {
    const key =
      options?.apiKey ??
      process.env.OPENAI_API_KEY ??
      process.env.LLM_API_KEY ??
      "";
    if (!key) {
      throw new Error("Missing OPENAI_API_KEY for EMBEDDING_PROVIDER=openai");
    }
    this.apiKey = key;
    this.model = options?.model ?? process.env.EMBEDDING_MODEL ?? "text-embedding-3-small";
    this.baseUrl = (
      options?.baseUrl ??
      process.env.OPENAI_BASE_URL ??
      "https://api.openai.com/v1"
    ).replace(/\/+$/, "");
  }

  async embed(text: string): Promise<number[]> {
    const response = await fetch(`${this.baseUrl}/embeddings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      signal: AbortSignal.timeout(20_000),
      body: JSON.stringify({
        model: this.model,
        input: text.slice(0, 8000),
      }),
    });
    if (!response.ok) {
      throw new Error(`OpenAI embedding request failed with HTTP ${response.status}`);
    }
    const data = (await response.json()) as { data?: { embedding?: number[] }[] };
    const values = data.data?.[0]?.embedding;
    if (!Array.isArray(values) || !values.length) {
      throw new Error("OpenAI returned empty embedding vector");
    }
    return l2Normalize(values);
  }
}

export const localSemanticEmbeddingProvider = new LocalSemanticEmbeddingProvider();

export function getEmbeddingProvider(): EmbeddingProvider {
  const configured = (process.env.EMBEDDING_PROVIDER ?? "local").trim().toLowerCase();
  if (configured === "local" || configured === "mock") {
    return localSemanticEmbeddingProvider;
  }
  if (configured === "gemini") {
    return new GeminiEmbeddingProvider();
  }
  if (configured === "openai") {
    return new OpenAIEmbeddingProvider();
  }
  if (configured === "auto") {
    if (process.env.GEMINI_API_KEY) return new GeminiEmbeddingProvider();
    if (process.env.OPENAI_API_KEY) return new OpenAIEmbeddingProvider();
    return localSemanticEmbeddingProvider;
  }
  return localSemanticEmbeddingProvider;
}

export function buildSemanticChunks(
  filename: string,
  invoice: Invoice,
  rawText: string
): string[] {
  const summaryParts = [
    `Document: ${filename}`,
    invoice.documentKind ? `Kind: ${invoice.documentKind}` : "",
    invoice.supplierName ? `Supplier: ${invoice.supplierName}` : "",
    invoice.customerName ? `Customer: ${invoice.customerName}` : "",
    invoice.invoiceNumber ? `Invoice: ${invoice.invoiceNumber}` : "",
    invoice.invoiceDate ? `Date: ${invoice.invoiceDate}` : "",
    invoice.totalAmount !== null
      ? `Total: ${invoice.currency ?? ""} ${invoice.totalAmount}`
      : "",
    ...invoice.lineItems
      .slice(0, 25)
      .map((li) => `Item: ${li.description ?? ""} ${li.amount ?? ""}`),
  ].filter(Boolean);

  const chunks: string[] = [];
  const headerSummary = summaryParts.join(" | ");
  const firstBody = rawText.slice(0, 2000).trim();
  chunks.push(`${headerSummary}\n${firstBody}`.trim());

  // Up to 3 additional body windows for large documents
  const remaining = rawText.slice(2000, 14000).trim();
  if (remaining.length > 200) {
    const step = 4000;
    for (let offset = 0; offset < remaining.length && chunks.length < 4; offset += step) {
      const piece = remaining.slice(offset, offset + step).trim();
      if (piece.length > 50) chunks.push(`${filename} | ${piece}`);
    }
  }

  return chunks;
}

export async function upsertDocumentEmbeddings(
  client: PoolClient,
  params: {
    tenantId: string;
    documentId: string;
    filename: string;
    invoice: Invoice;
    rawText: string;
  }
): Promise<void> {
  const reg = await client.query("SELECT to_regclass('public.document_embeddings') AS tbl");
  if (!reg.rows[0]?.tbl) return;

  const provider = getEmbeddingProvider();
  const chunks = buildSemanticChunks(params.filename, params.invoice, params.rawText);

  await client.query(
    "DELETE FROM document_embeddings WHERE tenant_id = $1 AND document_id = $2",
    [params.tenantId, params.documentId]
  );

  for (let idx = 0; idx < chunks.length; idx++) {
    let vector: number[];
    let usedProvider = provider.name;
    let usedModel = provider.model;
    try {
      vector = await provider.embed(chunks[idx]);
    } catch {
      // Fallback to deterministic local semantic embedding if external API times out
      vector = await localSemanticEmbeddingProvider.embed(chunks[idx]);
      usedProvider = localSemanticEmbeddingProvider.name;
      usedModel = localSemanticEmbeddingProvider.model;
    }

    await client.query(
      `INSERT INTO document_embeddings
        (tenant_id, document_id, chunk_index, chunk_text, provider, model, dimensions, embedding)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::real[])`,
      [
        params.tenantId,
        params.documentId,
        idx,
        chunks[idx].slice(0, 4000),
        usedProvider,
        usedModel,
        vector.length,
        vector,
      ]
    );
  }
}

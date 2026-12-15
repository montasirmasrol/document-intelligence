import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GeminiExtractionProvider,
  OpenAIExtractionProvider,
  getExtractionProvider,
  parseAndValidateLlmJson,
} from "@/lib/extraction";

describe("AI / LLM structured extraction schema & provider adapters", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("validates structured JSON, strips markdown fences, and sanitizes invalid dates to null", () => {
    const raw = "```json\n" + JSON.stringify({
      invoiceNumber: "INV-AI-900",
      invoiceDate: "2026-02-31", // invalid calendar date -> must become null
      supplierName: "Neural Systems Ltd",
      customerName: null,
      subtotal: "1,200.00",
      taxAmount: 120,
      totalAmount: 1320,
      currency: "usd",
      overallConfidence: 0.94,
      lineItems: [
        { description: "GPU Cluster Inference", quantity: 10, unitPrice: 120, amount: 1200 },
      ],
    }) + "\n```";

    const parsed = parseAndValidateLlmJson(raw);
    expect(parsed.invoiceNumber).toBe("INV-AI-900");
    expect(parsed.invoiceDate).toBeNull();
    expect(parsed.supplierName).toBe("Neural Systems Ltd");
    expect(parsed.subtotal).toBe(1200);
    expect(parsed.currency).toBe("USD");
    expect(parsed.lineItems).toHaveLength(1);
    expect(parsed.lineItems[0].amount).toBe(1200);
  });

  it("rejects malformed non-JSON LLM output safely", () => {
    expect(() => parseAndValidateLlmJson("Sorry, I cannot parse this invoice.")).toThrow(
      /malformed non-JSON/i
    );
  });

  it("calls Gemini structured JSON endpoint with prompt-injection delimiters", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      invoiceNumber: "GEM-101",
                      invoiceDate: "2026-06-01",
                      supplierName: "Vertex Supply",
                      customerName: "Acme",
                      subtotal: 200,
                      taxAmount: 20,
                      totalAmount: 220,
                      currency: "USD",
                      lineItems: [{ description: "API Credits", quantity: 2, unitPrice: 100, amount: 200 }],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 }
      )
    );

    const provider = new GeminiExtractionProvider({ apiKey: "test-key", model: "gemini-2.5-flash" });
    const invoice = await provider.extract("Invoice #GEM-101 Total: $220.00");

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const bodySent = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body));
    expect(bodySent.contents[0].parts[0].text).toContain("<DOCUMENT_CONTENT>");
    expect(invoice.invoiceNumber).toBe("GEM-101");
    expect(invoice.totalAmount).toBe(220);
    expect(invoice.lineItems).toHaveLength(1);
  });

  it("maps OpenAI HTTP 429/503 responses to retryable ETIMEDOUT error code", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("Rate limit", { status: 429 }));
    const provider = new OpenAIExtractionProvider({ apiKey: "test-key" });
    await expect(provider.extract("Invoice text")).rejects.toMatchObject({ code: "ETIMEDOUT" });
  });

  it("handles real-world OpenAI JSON quirks (null lineItems, string fieldEvidence, 0-100 confidence, currency symbols, and permanent insufficient_quota)", async () => {
    const quirkyOpenAiJson = JSON.stringify({
      invoiceNumber: "INV-OAI-55",
      invoiceDate: "March 15, 2026",
      supplierName: "OpenAI Test Vendor",
      customerName: null,
      subtotal: "$400.00",
      taxAmount: "$40.00",
      totalAmount: "$440.00",
      currency: "$",
      overallConfidence: 96,
      documentKind: "Invoice",
      lineItems: null,
      fieldEvidence: {
        invoiceNumber: "Page 1: INV-OAI-55",
        customerName: null,
      },
    });

    const parsed = parseAndValidateLlmJson(quirkyOpenAiJson);
    expect(parsed.invoiceNumber).toBe("INV-OAI-55");
    expect(parsed.invoiceDate).toBe("2026-03-15");
    expect(parsed.subtotal).toBe(400);
    expect(parsed.totalAmount).toBe(440);
    expect(parsed.currency).toBe("USD");
    expect(parsed.overallConfidence).toBeCloseTo(0.96);
    expect(parsed.documentKind).toBe("invoice");
    expect(parsed.lineItems).toEqual([]);
    expect(parsed.fieldEvidence?.invoiceNumber?.snippet).toBe("Page 1: INV-OAI-55");

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            code: "insufficient_quota",
            message: "You exceeded your current quota, please check your plan and billing details.",
          },
        }),
        { status: 429 }
      )
    );
    const provider = new OpenAIExtractionProvider({ apiKey: "test-key", model: "o3-mini" });
    await expect(provider.extract("Invoice text")).rejects.toMatchObject({
      code: "LLM_PROVIDER_ERROR",
    });
  });

  it("never leaks accidental secret values if an API key is mistakenly placed in LLM_PROVIDER", () => {
    const prev = process.env.LLM_PROVIDER;
    try {
      process.env.LLM_PROVIDER = "sk-proj-super-secret-accidental-key-value-12345";
      expect(() => getExtractionProvider()).toThrow(/<redacted>/);
      try {
        getExtractionProvider();
      } catch (err) {
        expect(String(err)).not.toContain("super-secret-accidental-key");
      }
    } finally {
      process.env.LLM_PROVIDER = prev;
    }
  });
});

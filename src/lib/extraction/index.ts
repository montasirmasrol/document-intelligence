import {
  extractInvoice,
  mockExtractionProvider,
  type ExtractionProvider,
} from "./mock";
import { GeminiExtractionProvider, OpenAIExtractionProvider } from "./llm";

export { extractInvoice, mockExtractionProvider, type ExtractionProvider };
export {
  GeminiExtractionProvider,
  OpenAIExtractionProvider,
  parseAndValidateLlmJson,
  llmInvoiceOutputSchema,
} from "./llm";
export {
  EXTRACTION_SCHEMA_VERSION,
  INVOICE_EXTRACTION_SYSTEM_PROMPT,
  buildExtractionUserPrompt,
} from "./prompts";

export function getExtractionProvider(): ExtractionProvider {
  const raw = (process.env.LLM_PROVIDER ?? "auto").trim();
  const configured = raw.toLowerCase();

  if (!configured || configured === "auto") {
    if (process.env.GEMINI_API_KEY) return new GeminiExtractionProvider();
    if (process.env.OPENAI_API_KEY) return new OpenAIExtractionProvider();
    if (process.env.LLM_API_KEY) {
      return (process.env.LLM_MODEL ?? "").toLowerCase().startsWith("gpt")
        ? new OpenAIExtractionProvider()
        : new GeminiExtractionProvider();
    }
    return mockExtractionProvider;
  }
  if (configured === "mock") {
    return mockExtractionProvider;
  }
  if (configured === "gemini") {
    return new GeminiExtractionProvider();
  }
  if (configured === "openai") {
    return new OpenAIExtractionProvider();
  }

  // Never echo raw LLM_PROVIDER values in errors/logs in case an API key was accidentally placed in LLM_PROVIDER
  const looksLikeSecret =
    raw.length > 16 || /^(?:sk-|aiza|rk-|pk-|eyj)/i.test(raw);
  const safeLabel = looksLikeSecret ? "<redacted>" : configured.replace(/[^a-z0-9_-]/g, "");

  throw Object.assign(
    new Error(
      `Unsupported LLM_PROVIDER (${safeLabel}). Set LLM_PROVIDER to one of: mock, auto, openai, gemini — and place your secret key in OPENAI_API_KEY or GEMINI_API_KEY.`
    ),
    { code: "INVALID_LLM_PROVIDER" }
  );
}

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
  const configured = (process.env.LLM_PROVIDER ?? "auto").trim().toLowerCase();

  if (configured === "mock") {
    return mockExtractionProvider;
  }
  if (configured === "gemini") {
    return new GeminiExtractionProvider();
  }
  if (configured === "openai") {
    return new OpenAIExtractionProvider();
  }
  if (configured === "auto") {
    if (process.env.GEMINI_API_KEY) return new GeminiExtractionProvider();
    if (process.env.OPENAI_API_KEY) return new OpenAIExtractionProvider();
    if (process.env.LLM_API_KEY) {
      return (process.env.LLM_MODEL ?? "").toLowerCase().startsWith("gpt")
        ? new OpenAIExtractionProvider()
        : new GeminiExtractionProvider();
    }
    return mockExtractionProvider;
  }

  throw new Error(
    `Unsupported LLM_PROVIDER "${configured}". Supported values: mock, auto, gemini, openai.`
  );
}

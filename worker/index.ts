import "dotenv/config";
import { createHash } from "node:crypto";
import { db } from "@/lib/db";
import { readObject } from "@/lib/storage";
import { detectType } from "@/lib/documents/detect";
import { parseDocument } from "@/lib/documents/parse";
import { EXTRACTION_SCHEMA_VERSION, getExtractionProvider } from "@/lib/extraction";
import { validateInvoice } from "@/lib/validation/invoice";
import { persistAndRunCrossVerification } from "@/lib/validation/cross-verify";
import { upsertDocumentEmbeddings } from "@/lib/search/embeddings";

const workerId = process.env.WORKER_ID ?? `worker-${process.pid}`;

const HIGH_SIGNAL_PAGE_RE =
  /\b(?:invoice|receipt|total|subtotal|tax|vat|gst|amount\s*due|balance\s*due|supplier|vendor|bill\s*to)\b/i;

/**
 * Builds an extraction context up to ~125k characters that preserves:
 * - Leading pages (header & vendor details)
 * - High-signal intermediate pages containing financial summary terms
 * - Trailing pages (where multi-hundred-page PDF statements/invoices place grand totals)
 */
export function buildSmartExtractionContext(
  pages: { number: number; text: string }[]
): string {
  if (!pages.length) return "";
  const totalChars = pages.reduce((acc, p) => acc + p.text.length, 0);
  if (totalChars <= 120_000) {
    return pages.map((p) => p.text).join("\n");
  }

  const headBudget = 65_000;
  const signalBudget = 30_000;
  const tailBudget = 25_000;
  const includedPages = new Set<number>();
  const headParts: string[] = [];
  let usedHead = 0;

  for (const p of pages) {
    if (usedHead >= headBudget) break;
    const chunk = p.text.slice(0, headBudget - usedHead);
    headParts.push(chunk);
    usedHead += chunk.length;
    includedPages.add(p.number);
  }

  // Reserve trailing pages from the end
  const tailCandidates: { number: number; text: string }[] = [];
  let usedTail = 0;
  for (let i = pages.length - 1; i >= 0; i--) {
    const p = pages[i];
    if (includedPages.has(p.number) || usedTail >= tailBudget) break;
    const chunk = p.text.slice(0, tailBudget - usedTail);
    tailCandidates.unshift({ number: p.number, text: chunk });
    usedTail += chunk.length;
    includedPages.add(p.number);
  }

  // Pick intermediate high-signal pages
  const signalParts: string[] = [];
  let usedSignal = 0;
  for (const p of pages) {
    if (includedPages.has(p.number) || usedSignal >= signalBudget) continue;
    if (HIGH_SIGNAL_PAGE_RE.test(p.text)) {
      const chunk = p.text.slice(0, signalBudget - usedSignal);
      signalParts.push(chunk);
      usedSignal += chunk.length;
      includedPages.add(p.number);
    }
  }

  return [
    ...headParts,
    ...signalParts,
    ...tailCandidates.map((t) => t.text),
  ].join("\n");
}

function toJsonbParam(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "number" && !Number.isFinite(value)) {
    return JSON.stringify(String(value));
  }
  return JSON.stringify(value);
}

async function claimJob() {
  const { rows } = await db.query(
    `WITH candidate AS (
       SELECT id FROM jobs
       WHERE (status = 'queued' AND available_at <= now())
          OR (status = 'processing' AND lease_expires_at < now())
       ORDER BY available_at, created_at
       LIMIT 1 FOR UPDATE SKIP LOCKED
     )
     UPDATE jobs j
     SET status = 'processing',
         locked_at = now(),
         locked_by = $1,
         lease_expires_at = now() + interval '5 minutes',
         attempts = attempts + 1,
         updated_at = now()
     FROM candidate c
     WHERE j.id = c.id
     RETURNING j.id, j.document_id, j.attempt_id, j.tenant_id`,
    [workerId]
  );
  return rows[0] as
    | { id: string; document_id: string; attempt_id: string; tenant_id: string }
    | undefined;
}

async function handle(job: NonNullable<Awaited<ReturnType<typeof claimJob>>>) {
  const started = Date.now();
  await db.query(
    "UPDATE documents SET status='processing', failure_code=NULL, failure_message=NULL WHERE id=$1",
    [job.document_id]
  );
  await db.query(
    "UPDATE processing_attempts SET status='processing', stage='reading', started_at=now() WHERE id=$1",
    [job.attempt_id]
  );

  // Periodic lease heartbeat so slow multi-minute OCR or LLM calls never lose their 5m lease
  const heartbeat = setInterval(() => {
    void db
      .query(
        "UPDATE jobs SET lease_expires_at = now() + interval '5 minutes', updated_at = now() WHERE id = $1 AND locked_by = $2",
        [job.id, workerId]
      )
      .catch(() => undefined);
  }, 60_000);
  heartbeat.unref?.();

  try {
    const { rows } = await db.query(
      "SELECT storage_key, original_filename, detected_mime, sha256 FROM documents WHERE id=$1 AND tenant_id=$2",
      [job.document_id, job.tenant_id]
    );
    if (!rows[0]) {
      throw Object.assign(new Error("Document not found"), { code: "DOCUMENT_NOT_FOUND" });
    }
    const docMeta = rows[0];
    const data = await readObject(docMeta.storage_key);
    if (createHash("sha256").update(data).digest("hex") !== docMeta.sha256) {
      throw Object.assign(new Error("Stored file checksum does not match upload"), {
        code: "CHECKSUM_MISMATCH",
      });
    }
    const { type, mime } = detectType(docMeta.original_filename, data);
    await db.query("UPDATE processing_attempts SET stage='parsing' WHERE id=$1", [
      job.attempt_id,
    ]);

    const { rows: savedPages } = await db.query(
      "SELECT page_number, text_content, metadata FROM document_pages WHERE document_id=$1 ORDER BY page_number",
      [job.document_id]
    );

    const collectedPages: { number: number; text: string }[] = savedPages.map((p) => ({
      number: Number(p.page_number),
      text: String(p.text_content ?? ""),
    }));
    let pageCount = savedPages.length;

    const ocrConfidences: { number: number; confidence: number }[] = savedPages
      .map((saved) => ({
        number: Number(saved.page_number),
        confidence: Number(saved.metadata?.confidence),
      }))
      .filter((value) => Number.isFinite(value.confidence));

    const savedPageNumbers = new Set<number>(
      savedPages.map((page) => Number(page.page_number))
    );

    for await (const page of parseDocument(type, data, {
      skipPages: savedPageNumbers,
      onProgressTotal: async (total) => {
        await db.query(
          "UPDATE documents SET page_count = $2, progress_total = $2 WHERE id = $1",
          [job.document_id, total]
        );
      },
    })) {
      pageCount++;
      collectedPages.push({ number: page.number, text: page.text });
      const confidence =
        typeof page.metadata?.confidence === "number" ? page.metadata.confidence : undefined;
      if (confidence !== undefined) {
        ocrConfidences.push({ number: page.number, confidence });
      }

      await db.query(
        `INSERT INTO document_pages (tenant_id, document_id, page_number, text_content, text_source, confidence, metadata)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (document_id, page_number)
         DO UPDATE SET text_content = EXCLUDED.text_content,
                       text_source = EXCLUDED.text_source,
                       confidence = EXCLUDED.confidence,
                       metadata = EXCLUDED.metadata`,
        [
          job.tenant_id,
          job.document_id,
          page.number,
          page.text,
          page.source,
          confidence === undefined ? null : Math.min(1, Math.max(0, confidence / 100)),
          page.metadata ?? {},
        ]
      );
      await db.query("UPDATE documents SET progress_done=$2 WHERE id=$1", [
        job.document_id,
        pageCount,
      ]);
      await db.query(
        "UPDATE jobs SET lease_expires_at=now()+interval '5 minutes', updated_at=now() WHERE id=$1 AND locked_by=$2",
        [job.id, workerId]
      );
    }

    if (!pageCount) {
      throw Object.assign(new Error("The document contains no pages or sheets"), {
        code: "EMPTY_DOCUMENT",
      });
    }

    collectedPages.sort((a, b) => a.number - b.number);
    const extractionText = buildSmartExtractionContext(collectedPages);

    await db.query(
      "UPDATE documents SET page_count=$2, progress_done=$2, progress_total=$2 WHERE id=$1",
      [job.document_id, pageCount]
    );
    await db.query(
      "UPDATE processing_attempts SET stage='extracting', pages_processed=$2 WHERE id=$1",
      [job.attempt_id, pageCount]
    );

    const provider = getExtractionProvider();
    const invoice = await provider.extract(extractionText);
    const findings = validateInvoice(invoice, [
      { text: extractionText },
      ...ocrConfidences.map(({ number, confidence }) => ({ text: "", number, confidence })),
    ]);

    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const { rows: revisionRows } = await client.query(
        "SELECT coalesce(max(revision),0)+1 AS revision FROM extraction_results WHERE document_id=$1",
        [job.document_id]
      );
      const revision = Number(revisionRows[0].revision);

      await client.query(
        "UPDATE validation_findings SET status='resolved', resolved_at=now() WHERE document_id=$1 AND status='open'",
        [job.document_id]
      );

      const { rows: resultRows } = await client.query(
        `INSERT INTO extraction_results
          (tenant_id, document_id, revision, invoice_number, invoice_date, supplier_name, customer_name,
           subtotal, tax_amount, total_amount, currency, overall_confidence, raw_json, schema_version, provider, model)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         RETURNING id`,
        [
          job.tenant_id,
          job.document_id,
          revision,
          invoice.invoiceNumber,
          invoice.invoiceDate,
          invoice.supplierName,
          invoice.customerName,
          invoice.subtotal,
          invoice.taxAmount,
          invoice.totalAmount,
          invoice.currency,
          invoice.overallConfidence ?? null,
          invoice,
          EXTRACTION_SCHEMA_VERSION,
          provider.name,
          provider.model,
        ]
      );
      const resultId = resultRows[0].id;

      for (const [index, item] of invoice.lineItems.entries()) {
        await client.query(
          `INSERT INTO line_items
            (tenant_id, result_id, line_number, description, quantity, unit_price, amount, tax_amount, currency, confidence, evidence)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)`,
          [
            job.tenant_id,
            resultId,
            index + 1,
            item.description,
            item.quantity,
            item.unitPrice,
            item.amount,
            item.taxAmount ?? null,
            item.currency ?? invoice.currency,
            item.confidence ?? null,
            JSON.stringify(item.evidence ?? []),
          ]
        );
      }

      // PDF <-> PDF and PDF <-> Excel/CSV cross-verification + active duplicate detection
      const crossResult = await persistAndRunCrossVerification(client, {
        tenantId: job.tenant_id,
        documentId: job.document_id,
        resultId,
        filename: docMeta.original_filename,
        detectedMime: docMeta.detected_mime ?? mime,
        invoice,
      });
      findings.push(...crossResult.findings);

      for (const finding of findings) {
        await client.query(
          `INSERT INTO validation_findings
            (tenant_id, document_id, result_id, code, severity, field_path, message, expected, observed)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb)`,
          [
            job.tenant_id,
            job.document_id,
            resultId,
            finding.code,
            finding.severity,
            finding.fieldPath,
            finding.message,
            toJsonbParam(finding.expected),
            toJsonbParam(finding.observed),
          ]
        );
      }

      // Compute & upsert semantic search embeddings
      await upsertDocumentEmbeddings(client, {
        tenantId: job.tenant_id,
        documentId: job.document_id,
        filename: docMeta.original_filename,
        invoice,
        rawText: extractionText,
      });

      const blockingFindings = findings.filter(
        (f) => f.severity === "error" || f.severity === "warning"
      );
      await client.query(
        "UPDATE documents SET current_result_id=$2, status=$3, completed_at=now() WHERE id=$1",
        [job.document_id, resultId, blockingFindings.length ? "needs_review" : "completed"]
      );
      await client.query(
        "UPDATE jobs SET status='completed', lease_expires_at=NULL, updated_at=now() WHERE id=$1",
        [job.id]
      );
      await client.query(
        "UPDATE processing_attempts SET status='completed', stage='done', finished_at=now(), duration_ms=$2 WHERE id=$1",
        [job.attempt_id, Date.now() - started]
      );
      await client.query(
        "INSERT INTO audit_events (tenant_id, document_id, event_type, details) VALUES ($1,$2,'processing.completed',$3)",
        [
          job.tenant_id,
          job.document_id,
          {
            revision,
            provider: provider.name,
            findingCount: findings.length,
            crossVerifiedCount: crossResult.outcomes.length,
          },
        ]
      );
      await client.query("COMMIT");
      console.log(
        JSON.stringify({
          event: "job.completed",
          documentId: job.document_id,
          revision,
          provider: provider.name,
          findings: findings.length,
          crossVerified: crossResult.outcomes.length,
          ms: Date.now() - started,
        })
      );
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown processing error";
    const code = (error as { code?: string }).code ?? "PROCESSING_FAILED";
    const { rows } = await db.query("SELECT attempts, max_attempts FROM jobs WHERE id=$1", [
      job.id,
    ]);
    const retryableCodes = new Set([
      "ECONNRESET",
      "ETIMEDOUT",
      "ECONNREFUSED",
      "EAI_AGAIN",
      "57P01",
      "40001",
      "40P01",
    ]);
    const retry = Boolean(
      rows[0] && retryableCodes.has(code) && rows[0].attempts < rows[0].max_attempts
    );
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "UPDATE jobs SET status='failed', lease_expires_at=NULL, last_error=$2, updated_at=now() WHERE id=$1",
        [job.id, message]
      );
      await client.query(
        "UPDATE processing_attempts SET status='failed', stage='failed', finished_at=now(), duration_ms=$2, error_code=$3, error_message=$4, retryable=$5 WHERE id=$1",
        [job.attempt_id, Date.now() - started, code, message, Boolean(retry)]
      );
      if (retry) {
        const { rows: nextNumber } = await client.query(
          "SELECT coalesce(max(attempt_number),0)+1 AS n FROM processing_attempts WHERE document_id=$1",
          [job.document_id]
        );
        const { rows: attempt } = await client.query(
          "INSERT INTO processing_attempts (tenant_id, document_id, attempt_number, status, error_code, error_message, retryable) VALUES ($1,$2,$3,'queued',$4,$5,true) RETURNING id",
          [job.tenant_id, job.document_id, nextNumber[0].n, code, message]
        );
        const delayMs = Math.min(
          300_000,
          10_000 * 2 ** Math.max(0, Number(rows[0].attempts) - 1) + Math.random() * 10_000
        );
        await client.query(
          "INSERT INTO jobs (tenant_id, document_id, attempt_id, available_at, attempts, max_attempts) VALUES ($1,$2,$3,now()+($4 * interval '1 millisecond'),$5,$6)",
          [
            job.tenant_id,
            job.document_id,
            attempt[0].id,
            delayMs,
            rows[0].attempts,
            rows[0].max_attempts,
          ]
        );
      }
      await client.query(
        "UPDATE documents SET status=$2, failure_code=$3, failure_message=$4, completed_at=CASE WHEN $2='failed' THEN now() ELSE NULL END WHERE id=$1",
        [job.document_id, retry ? "queued" : "failed", code, message]
      );
      await client.query("COMMIT");
    } catch (persistError) {
      await client.query("ROLLBACK");
      throw persistError;
    } finally {
      client.release();
    }
    console.error(
      JSON.stringify({
        event: "job.failed",
        documentId: job.document_id,
        code,
        retry,
        message,
      })
    );
  } finally {
    clearInterval(heartbeat);
  }
}

async function run() {
  console.log(`Worker ${workerId} started`);
  let running = true;
  const stop = () => {
    running = false;
    console.log(`Worker ${workerId} shutting down after current job`);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  while (running) {
    try {
      const job = await claimJob();
      if (job) await handle(job);
      else
        await new Promise((resolve) =>
          setTimeout(resolve, Number(process.env.POLL_INTERVAL_MS ?? 1500))
        );
    } catch (error) {
      console.error("Worker polling failed", error);
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(30_000, Number(process.env.POLL_INTERVAL_MS ?? 1500) * 5))
      );
    }
  }
  await db.end().catch(() => undefined);
}

// Allow importing `buildSmartExtractionContext` in tests without starting the infinite polling loop
const isDirectEntry =
  process.argv[1] &&
  process.argv[1].replace(/\\/g, "/").endsWith("/worker/index.ts");

if (isDirectEntry) {
  run().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

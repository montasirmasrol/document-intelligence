import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { db, getSchemaCapabilities } from "@/lib/db";
import { requireAuth } from "@/lib/auth";
import { apiError, assertUuid, handleApiError } from "@/lib/api";
import type { Invoice, InvoiceLineItem } from "@/lib/documents/types";
import { EXTRACTION_SCHEMA_VERSION } from "@/lib/extraction";
import { validateInvoice } from "@/lib/validation/invoice";
import { persistAndRunCrossVerification } from "@/lib/validation/cross-verify";
import { upsertDocumentEmbeddings } from "@/lib/search/embeddings";

const fields = [
  "invoice_number",
  "invoice_date",
  "supplier_name",
  "customer_name",
  "subtotal",
  "tax_amount",
  "total_amount",
  "currency",
] as const;

const columnMap: Record<(typeof fields)[number], keyof Invoice> = {
  invoice_number: "invoiceNumber",
  invoice_date: "invoiceDate",
  supplier_name: "supplierName",
  customer_name: "customerName",
  subtotal: "subtotal",
  tax_amount: "taxAmount",
  total_amount: "totalAmount",
  currency: "currency",
};

const lineItemInputSchema = z.object({
  description: z.union([z.string().max(500), z.null()]).optional(),
  quantity: z.union([z.string(), z.number(), z.null()]).optional(),
  unitPrice: z.union([z.string(), z.number(), z.null()]).optional(),
  amount: z.union([z.string(), z.number(), z.null()]).optional(),
});

const correctionSchema = z
  .object({
    invoice_number: z.union([z.string().max(500), z.null()]).optional(),
    invoice_date: z.union([z.string().max(25), z.null()]).optional(),
    supplier_name: z.union([z.string().max(500), z.null()]).optional(),
    customer_name: z.union([z.string().max(500), z.null()]).optional(),
    subtotal: z.union([z.string(), z.number(), z.null()]).optional(),
    tax_amount: z.union([z.string(), z.number(), z.null()]).optional(),
    total_amount: z.union([z.string(), z.number(), z.null()]).optional(),
    currency: z.union([z.string().max(10), z.null()]).optional(),
    correction_reason: z.string().trim().max(1000).optional(),
    line_items: z.array(lineItemInputSchema).max(500).optional(),
  })
  .strict();

function parseOptionalBoundedNumber(raw: unknown, fieldName: string): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const num = typeof raw === "number" ? raw : Number(String(raw).replaceAll(",", "").trim());
  if (!Number.isFinite(num) || Math.abs(num) >= 1e14) {
    throw apiError(
      `${fieldName} must be a finite numeric amount below 100,000,000,000,000`,
      400,
      "INVALID_AMOUNT"
    );
  }
  return num;
}

function toJsonbParam(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "number" && !Number.isFinite(value)) return JSON.stringify(String(value));
  return JSON.stringify(value);
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const requestId = randomUUID();
  let client;
  try {
    const auth = await requireAuth(request, "reviewer");
    const tenantId = auth.tenantId;
    const { id } = await params;
    assertUuid(id, "document id");

    const body: unknown = await request.json().catch(() => null);
    const parsed = correctionSchema.safeParse(body);
    if (!parsed.success) {
      throw apiError(
        "Provide valid invoice fields; unknown or out-of-range fields are not accepted",
        400,
        "INVALID_BODY",
        parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }))
      );
    }
    const input = parsed.data as Record<string, unknown>;

    client = await db.connect();
    const caps = await getSchemaCapabilities(client);
    await client.query("BEGIN");

    const { rows } = await client.query(
      `SELECT d.current_result_id, d.original_filename, d.detected_mime,
              r.*, r.invoice_date::text AS invoice_date_text
       FROM documents d
       LEFT JOIN extraction_results r ON r.id = d.current_result_id
       WHERE d.id = $1 AND d.tenant_id = $2
       FOR UPDATE OF d`,
      [id, tenantId]
    );

    if (!rows[0]) {
      throw apiError("Document not found", 404, "NOT_FOUND");
    }
    if (!rows[0].current_result_id) {
      throw apiError("Document has no extracted result to correct", 409, "NO_RESULT");
    }

    const previous = rows[0];
    const existingLinesRes = await client.query(
      `SELECT description, quantity, unit_price, amount, tax_amount, currency
       FROM line_items
       WHERE result_id = $1
       ORDER BY line_number`,
      [previous.current_result_id]
    );
    const previousLineItems: InvoiceLineItem[] = existingLinesRes.rowCount
      ? existingLinesRes.rows.map((li) => ({
          description: li.description,
          quantity: li.quantity === null ? null : Number(li.quantity),
          unitPrice: li.unit_price === null ? null : Number(li.unit_price),
          amount: li.amount === null ? null : Number(li.amount),
          taxAmount: li.tax_amount === null ? null : Number(li.tax_amount),
          currency: li.currency?.trim() ?? null,
        }))
      : previous.raw_json?.lineItems ?? [];

    const invoice: Invoice = {
      invoiceNumber: previous.invoice_number,
      invoiceDate: previous.invoice_date_text ?? null,
      supplierName: previous.supplier_name,
      customerName: previous.customer_name,
      subtotal: previous.subtotal === null ? null : Number(previous.subtotal),
      taxAmount: previous.tax_amount === null ? null : Number(previous.tax_amount),
      totalAmount: previous.total_amount === null ? null : Number(previous.total_amount),
      currency: previous.currency?.trim() ?? null,
      lineItems: previousLineItems,
      documentKind: previous.raw_json?.documentKind ?? "invoice",
      ledgerRows: previous.raw_json?.ledgerRows ?? [],
      overallConfidence: 1.0,
    };

    for (const field of fields) {
      if (!(field in input)) continue;
      const property = columnMap[field];
      const value = input[field];
      if (value === "" || value === null || value === undefined) {
        (invoice[property] as string | number | null) = null;
      } else if (["subtotal", "tax_amount", "total_amount"].includes(field)) {
        (invoice[property] as number | null) = parseOptionalBoundedNumber(value, field);
      } else if (field === "currency") {
        const ccy = String(value).trim().toUpperCase();
        if (ccy && !/^[A-Z]{3}$/.test(ccy)) {
          throw apiError(
            "currency must be a 3-letter ISO code (e.g. USD, EUR, BDT) or blank",
            400,
            "INVALID_CURRENCY"
          );
        }
        invoice.currency = ccy || null;
      } else if (field === "invoice_date") {
        const dateStr = String(value).trim().slice(0, 10);
        invoice.invoiceDate = dateStr || null;
      } else {
        if (typeof value !== "string" || value.length > 500) {
          throw apiError(
            `${field} must be text up to 500 characters`,
            400,
            "INVALID_VALUE"
          );
        }
        (invoice[property] as string | null) = value.trim() || null;
      }
    }

    if (Array.isArray(parsed.data.line_items)) {
      invoice.lineItems = parsed.data.line_items
        .map((li) => {
          const quantity = parseOptionalBoundedNumber(li.quantity, "line_items.quantity");
          const unitPrice = parseOptionalBoundedNumber(li.unitPrice, "line_items.unitPrice");
          let amount = parseOptionalBoundedNumber(li.amount, "line_items.amount");
          if (amount === null && quantity !== null && unitPrice !== null) {
            const computed = Math.round(quantity * unitPrice * 10000) / 10000;
            if (Math.abs(computed) < 1e14) amount = computed;
          }
          return {
            description: li.description ? li.description.trim() || null : null,
            quantity,
            unitPrice,
            amount,
            currency: invoice.currency,
          };
        })
        .filter(
          (li) =>
            li.description !== null ||
            li.quantity !== null ||
            li.unitPrice !== null ||
            li.amount !== null
        );
    }

    const parsedDate = invoice.invoiceDate
      ? new Date(`${invoice.invoiceDate}T00:00:00.000Z`)
      : null;
    if (
      invoice.invoiceDate &&
      (!/^\d{4}-\d{2}-\d{2}$/.test(invoice.invoiceDate) ||
        !parsedDate ||
        !Number.isFinite(parsedDate.getTime()) ||
        parsedDate.toISOString().slice(0, 10) !== invoice.invoiceDate)
    ) {
      throw apiError(
        "invoice_date must be a real date in YYYY-MM-DD format",
        400,
        "INVALID_DATE"
      );
    }

    const revision = Number(previous.revision) + 1;
    const inserted = caps.hasUsersAndActors
      ? await client.query(
          `INSERT INTO extraction_results
            (tenant_id, document_id, revision, invoice_number, invoice_date, supplier_name, customer_name,
             subtotal, tax_amount, total_amount, currency, overall_confidence, raw_json, provider, model, schema_version, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,1.0,$12,'manual_correction',NULL,$13,$14)
           RETURNING id`,
          [
            tenantId,
            id,
            revision,
            invoice.invoiceNumber,
            invoice.invoiceDate,
            invoice.supplierName,
            invoice.customerName,
            invoice.subtotal,
            invoice.taxAmount,
            invoice.totalAmount,
            invoice.currency,
            invoice,
            EXTRACTION_SCHEMA_VERSION,
            auth.userId,
          ]
        )
      : await client.query(
          `INSERT INTO extraction_results
            (tenant_id, document_id, revision, invoice_number, invoice_date, supplier_name, customer_name,
             subtotal, tax_amount, total_amount, currency, overall_confidence, raw_json, provider, model, schema_version)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,1.0,$12,'manual_correction',NULL,$13)
           RETURNING id`,
          [
            tenantId,
            id,
            revision,
            invoice.invoiceNumber,
            invoice.invoiceDate,
            invoice.supplierName,
            invoice.customerName,
            invoice.subtotal,
            invoice.taxAmount,
            invoice.totalAmount,
            invoice.currency,
            invoice,
            EXTRACTION_SCHEMA_VERSION,
          ]
        );
    const resultId = inserted.rows[0].id;

    for (const [index, item] of invoice.lineItems.entries()) {
      await client.query(
        `INSERT INTO line_items (tenant_id, result_id, line_number, description, quantity, unit_price, amount, currency, evidence)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`,
        [
          tenantId,
          resultId,
          index + 1,
          item.description,
          item.quantity,
          item.unitPrice,
          item.amount,
          invoice.currency,
          JSON.stringify([]),
        ]
      );
    }

    const normalize = (value: unknown) =>
      value instanceof Date
        ? value.toISOString().slice(0, 10)
        : value === null || value === undefined
        ? null
        : typeof value === "number" ||
          (typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value.trim()))
        ? Number(value).toFixed(4)
        : String(value).trim();

    for (const field of fields) {
      const property = columnMap[field];
      const oldValue =
        field === "invoice_date"
          ? previous.invoice_date_text
          : (previous as Record<string, unknown>)[field];
      const newValue = invoice[property];
      if (normalize(oldValue) !== normalize(newValue)) {
        if (caps.hasUsersAndActors) {
          await client.query(
            `INSERT INTO corrections (tenant_id, document_id, result_id, user_id, field_path, old_value, new_value, reason)
             VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8)`,
            [
              tenantId,
              id,
              resultId,
              auth.userId,
              field,
              oldValue === null ? null : JSON.stringify(oldValue),
              newValue === null ? null : JSON.stringify(newValue),
              parsed.data.correction_reason || null,
            ]
          );
        } else {
          await client.query(
            `INSERT INTO corrections (tenant_id, document_id, result_id, field_path, old_value, new_value, reason)
             VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7)`,
            [
              tenantId,
              id,
              resultId,
              field,
              oldValue === null ? null : JSON.stringify(oldValue),
              newValue === null ? null : JSON.stringify(newValue),
              parsed.data.correction_reason || null,
            ]
          );
        }
      }
    }

    if (
      Array.isArray(parsed.data.line_items) &&
      JSON.stringify(previousLineItems) !== JSON.stringify(invoice.lineItems)
    ) {
      if (caps.hasUsersAndActors) {
        await client.query(
          `INSERT INTO corrections (tenant_id, document_id, result_id, user_id, field_path, old_value, new_value, reason)
           VALUES ($1,$2,$3,$4,'line_items',$5::jsonb,$6::jsonb,$7)`,
          [
            tenantId,
            id,
            resultId,
            auth.userId,
            JSON.stringify(previousLineItems),
            JSON.stringify(invoice.lineItems),
            parsed.data.correction_reason || null,
          ]
        );
      } else {
        await client.query(
          `INSERT INTO corrections (tenant_id, document_id, result_id, field_path, old_value, new_value, reason)
           VALUES ($1,$2,$3,'line_items',$4::jsonb,$5::jsonb,$6)`,
          [
            tenantId,
            id,
            resultId,
            JSON.stringify(previousLineItems),
            JSON.stringify(invoice.lineItems),
            parsed.data.correction_reason || null,
          ]
        );
      }
    }

    await client.query(
      "UPDATE validation_findings SET status='resolved', resolved_at=now() WHERE document_id=$1 AND status='open'",
      [id]
    );

    const { rows: pages } = await client.query(
      "SELECT page_number AS number, text_content AS text, metadata FROM document_pages WHERE document_id=$1 ORDER BY page_number",
      [id]
    );
    const validationPages = pages.map((page) => ({
      text: String(page.text ?? ""),
      number: Number(page.number),
      confidence:
        typeof page.metadata?.confidence === "number" ? page.metadata.confidence : undefined,
    }));

    const findings = validateInvoice(invoice, validationPages);
    const crossResult = await persistAndRunCrossVerification(client, {
      tenantId,
      documentId: id,
      resultId,
      filename: previous.original_filename,
      detectedMime: previous.detected_mime,
      invoice,
    });
    findings.push(...crossResult.findings);

    for (const finding of findings) {
      await client.query(
        `INSERT INTO validation_findings
          (tenant_id, document_id, result_id, code, severity, field_path, message, expected, observed)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb)`,
        [
          tenantId,
          id,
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

    const rawText = validationPages
      .map((p) => p.text)
      .join("\n")
      .slice(0, 30_000);
    await upsertDocumentEmbeddings(client, {
      tenantId,
      documentId: id,
      filename: previous.original_filename,
      invoice,
      rawText,
    });

    const blockingFindings = findings.filter(
      (f) => f.severity === "error" || f.severity === "warning"
    );
    const nextDocStatus = blockingFindings.length ? "needs_review" : "completed";
    await client.query(
      "UPDATE documents SET current_result_id=$2, status=$3, completed_at=now() WHERE id=$1",
      [id, resultId, nextDocStatus]
    );

    if (caps.hasUsersAndActors) {
      await client.query(
        "INSERT INTO audit_events (tenant_id, actor_user_id, document_id, event_type, details) VALUES ($1,$2,$3,'result.corrected',$4)",
        [tenantId, auth.userId, id, { revision, reason: parsed.data.correction_reason || null }]
      );
    } else {
      await client.query(
        "INSERT INTO audit_events (tenant_id, document_id, event_type, details) VALUES ($1,$2,'result.corrected',$3)",
        [tenantId, id, { revision, reason: parsed.data.correction_reason || null }]
      );
    }

    await client.query("COMMIT");
    return NextResponse.json(
      { documentId: id, resultId, revision, status: nextDocStatus, findings },
      { headers: { "X-Request-Id": requestId } }
    );
  } catch (error) {
    if (client) await client.query("ROLLBACK").catch(() => undefined);
    return handleApiError(error, requestId);
  } finally {
    client?.release();
  }
}

import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { db, getSchemaCapabilities } from "@/lib/db";
import { requireAuth } from "@/lib/auth";
import { apiError, assertUuid, handleApiError } from "@/lib/api";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const requestId = randomUUID();
  try {
    const auth = await requireAuth(request, "viewer");
    const { id } = await params;
    assertUuid(id, "document id");
    const caps = await getSchemaCapabilities();

    const crossVerifySelect = caps.hasCrossVerify
      ? `coalesce((
           SELECT json_agg(json_build_object(
             'id', cv.id,
             'comparisonKind', cv.comparison_kind,
             'status', cv.status,
             'invoiceNumber', cv.invoice_number,
             'targetDocumentId', CASE WHEN cv.source_document_id = d.id THEN cv.target_document_id ELSE cv.source_document_id END,
             'counterpartFilename', CASE WHEN cv.source_document_id = d.id THEN cv.counterpart_filename ELSE (SELECT sd.original_filename FROM documents sd WHERE sd.id = cv.source_document_id) END,
             'discrepancies', cv.discrepancies
           ) ORDER BY cv.created_at DESC)
           FROM cross_verifications cv
           WHERE (cv.source_document_id = d.id AND cv.source_result_id = d.current_result_id)
              OR (
                cv.target_document_id = d.id
                AND EXISTS (
                  SELECT 1 FROM documents sd
                  WHERE sd.id = cv.source_document_id
                    AND sd.current_result_id = cv.source_result_id
                )
              )
         ), '[]'::json) AS cross_verifications`
      : `'[]'::json AS cross_verifications`;

    const { rows } = await db.query(
      `SELECT d.*,
              r.id AS result_id, r.revision, r.invoice_number, r.invoice_date::text AS invoice_date,
              r.supplier_name, r.customer_name, r.subtotal, r.tax_amount, r.total_amount,
              r.currency, r.overall_confidence, r.provider, r.model, r.schema_version, r.raw_json,
              coalesce((
                SELECT json_agg(json_build_object(
                  'id', li.id,
                  'lineNumber', li.line_number,
                  'description', li.description,
                  'quantity', li.quantity,
                  'unitPrice', li.unit_price,
                  'amount', li.amount,
                  'taxAmount', li.tax_amount,
                  'currency', trim(li.currency),
                  'confidence', li.confidence
                ) ORDER BY li.line_number)
                FROM line_items li
                WHERE li.result_id = d.current_result_id
              ), '[]'::json) AS line_items,
              coalesce((
                SELECT json_agg(json_build_object(
                  'id', f.id,
                  'code', f.code,
                  'severity', f.severity,
                  'fieldPath', f.field_path,
                  'message', f.message,
                  'expected', f.expected,
                  'observed', f.observed,
                  'status', f.status
                ) ORDER BY f.created_at)
                FROM validation_findings f
                WHERE f.document_id = d.id
                  AND f.result_id = d.current_result_id
                  AND f.status = 'open'
              ), '[]'::json) AS findings,
              ${crossVerifySelect},
              '[]'::json AS pages
       FROM documents d
       LEFT JOIN extraction_results r ON r.id = d.current_result_id
       WHERE d.id = $1 AND d.tenant_id = $2`,
      [id, auth.tenantId]
    );

    if (!rows[0]) {
      throw apiError("Document not found", 404, "NOT_FOUND");
    }

    return NextResponse.json(
      { document: rows[0] },
      { headers: { "X-Request-Id": requestId } }
    );
  } catch (error) {
    return handleApiError(error, requestId);
  }
}

import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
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

    const exists = await db.query(
      "SELECT 1 FROM documents WHERE id = $1 AND tenant_id = $2",
      [id, auth.tenantId]
    );
    if (!exists.rowCount) {
      throw apiError("Document not found", 404, "NOT_FOUND");
    }

    const { rows } = await db.query(
      `SELECT a.id, a.attempt_number, a.status, a.stage, a.started_at, a.finished_at,
              a.duration_ms, a.pages_processed, a.error_code,
              left(a.error_message, 500) AS error_message, a.retryable
       FROM processing_attempts a
       WHERE a.document_id = $1 AND a.tenant_id = $2
       ORDER BY a.attempt_number DESC`,
      [id, auth.tenantId]
    );

    return NextResponse.json(
      { attempts: rows },
      { headers: { "X-Request-Id": requestId } }
    );
  } catch (error) {
    return handleApiError(error, requestId);
  }
}

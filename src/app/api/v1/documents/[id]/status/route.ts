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

    const { rows } = await db.query(
      `SELECT id, status, progress_done, progress_total, page_count,
              failure_code, failure_message, current_result_id, completed_at
       FROM documents
       WHERE id = $1 AND tenant_id = $2`,
      [id, auth.tenantId]
    );
    if (!rows[0]) {
      throw apiError("Document not found", 404, "NOT_FOUND");
    }
    return NextResponse.json(
      { status: rows[0] },
      { headers: { "X-Request-Id": requestId } }
    );
  } catch (error) {
    return handleApiError(error, requestId);
  }
}

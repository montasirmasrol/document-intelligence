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

    const u = new URL(request.url);
    const limit = Math.min(200, Math.max(1, Number(u.searchParams.get("limit") ?? 50) || 50));
    const offset = Math.max(0, Number(u.searchParams.get("offset") ?? 0) || 0);

    const count = await db.query(
      `SELECT count(p.page_number)::int AS total
       FROM documents d
       LEFT JOIN document_pages p ON p.document_id = d.id
       WHERE d.id = $1 AND d.tenant_id = $2
       GROUP BY d.id`,
      [id, auth.tenantId]
    );
    if (!count.rowCount) {
      throw apiError("Document not found", 404, "NOT_FOUND");
    }

    const { rows } = await db.query(
      `SELECT p.page_number AS number, p.text_source AS source, p.text_content AS text,
              p.confidence, p.metadata
       FROM document_pages p
       JOIN documents d ON d.id = p.document_id
       WHERE p.document_id = $1 AND d.tenant_id = $2
       ORDER BY p.page_number
       LIMIT $3 OFFSET $4`,
      [id, auth.tenantId, limit, offset]
    );

    return NextResponse.json(
      { pages: rows, total: count.rows[0].total, limit, offset },
      { headers: { "X-Request-Id": requestId } }
    );
  } catch (error) {
    return handleApiError(error, requestId);
  }
}

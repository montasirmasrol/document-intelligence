import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { db, getSchemaCapabilities } from "@/lib/db";
import { requireAuth } from "@/lib/auth";
import { apiError, assertUuid, handleApiError } from "@/lib/api";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const requestId = randomUUID();
  let client;
  try {
    const auth = await requireAuth(request, "reviewer");
    const { id } = await params;
    assertUuid(id, "document id");

    client = await db.connect();
    const caps = await getSchemaCapabilities(client);
    await client.query("BEGIN");

    const doc = await client.query(
      "SELECT id, status FROM documents WHERE id = $1 AND tenant_id = $2 FOR UPDATE",
      [id, auth.tenantId]
    );
    if (!doc.rowCount) {
      throw apiError("Document not found", 404, "NOT_FOUND");
    }
    if (["queued", "processing"].includes(doc.rows[0].status)) {
      throw apiError(
        "Document is already queued or processing",
        409,
        "ALREADY_PROCESSING"
      );
    }

    const attemptNumber = await client.query(
      "SELECT coalesce(max(attempt_number), 0) + 1 AS n FROM processing_attempts WHERE document_id = $1",
      [id]
    );
    const attempt = await client.query(
      "INSERT INTO processing_attempts (tenant_id, document_id, attempt_number, status) VALUES ($1,$2,$3,'queued') RETURNING id",
      [auth.tenantId, id, attemptNumber.rows[0].n]
    );
    await client.query(
      "INSERT INTO jobs (tenant_id, document_id, attempt_id) VALUES ($1,$2,$3)",
      [auth.tenantId, id, attempt.rows[0].id]
    );
    await client.query("DELETE FROM document_pages WHERE document_id = $1", [id]);
    await client.query(
      "UPDATE documents SET status='queued', progress_done=0, progress_total=NULL, failure_code=NULL, failure_message=NULL WHERE id = $1",
      [id]
    );

    if (caps.hasUsersAndActors) {
      await client.query(
        "INSERT INTO audit_events (tenant_id, actor_user_id, document_id, event_type, details) VALUES ($1,$2,$3,'document.reprocess_requested',$4)",
        [auth.tenantId, auth.userId, id, { attemptNumber: attemptNumber.rows[0].n }]
      );
    } else {
      await client.query(
        "INSERT INTO audit_events (tenant_id, document_id, event_type, details) VALUES ($1,$2,'document.reprocess_requested',$3)",
        [auth.tenantId, id, { attemptNumber: attemptNumber.rows[0].n }]
      );
    }

    await client.query("COMMIT");
    return NextResponse.json(
      { documentId: id, status: "queued", attemptNumber: attemptNumber.rows[0].n },
      { status: 202, headers: { "X-Request-Id": requestId } }
    );
  } catch (error) {
    if (client) await client.query("ROLLBACK").catch(() => undefined);
    return handleApiError(error, requestId);
  } finally {
    client?.release();
  }
}

import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { db, getSchemaCapabilities } from "@/lib/db";
import { requireAuth } from "@/lib/auth";
import { apiError, assertUuid, handleApiError } from "@/lib/api";

const schema = z
  .object({
    action: z.enum(["resolve", "dismiss"]).default("resolve"),
    reason: z.string().trim().min(1).max(1000),
  })
  .strict();

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; findingId: string }> }
) {
  const requestId = randomUUID();
  let client;
  try {
    const auth = await requireAuth(request, "reviewer");
    const { id, findingId } = await params;
    assertUuid(id, "document id");
    assertUuid(findingId, "findingId");

    const parsed = schema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      throw apiError("Provide a valid action ('resolve' or 'dismiss') and non-empty reason", 400, "INVALID_BODY");
    }

    client = await db.connect();
    const caps = await getSchemaCapabilities(client);
    await client.query("BEGIN");

    const nextStatus = parsed.data.action === "dismiss" ? "dismissed" : "resolved";

    const result = caps.hasUsersAndActors
      ? await client.query(
          `UPDATE validation_findings f
           SET status = $4, resolved_at = now(), resolved_by = $5
           FROM documents d
           WHERE f.id = $1
             AND f.document_id = $2
             AND d.id = f.document_id
             AND d.tenant_id = $3
             AND f.result_id = d.current_result_id
             AND f.status = 'open'
           RETURNING f.result_id`,
          [findingId, id, auth.tenantId, nextStatus, auth.userId]
        )
      : await client.query(
          `UPDATE validation_findings f
           SET status = $4, resolved_at = now()
           FROM documents d
           WHERE f.id = $1
             AND f.document_id = $2
             AND d.id = f.document_id
             AND d.tenant_id = $3
             AND f.result_id = d.current_result_id
             AND f.status = 'open'
           RETURNING f.result_id`,
          [findingId, id, auth.tenantId, nextStatus]
        );

    if (!result.rowCount) {
      throw apiError("Open finding not found for current revision", 404, "NOT_FOUND");
    }

    if (caps.hasUsersAndActors) {
      await client.query(
        "INSERT INTO audit_events (tenant_id, actor_user_id, document_id, event_type, details) VALUES ($1,$2,$3,$4,$5)",
        [
          auth.tenantId,
          auth.userId,
          id,
          `finding.${parsed.data.action}`,
          { findingId, reason: parsed.data.reason },
        ]
      );
    } else {
      await client.query(
        "INSERT INTO audit_events (tenant_id, document_id, event_type, details) VALUES ($1,$2,$3,$4)",
        [auth.tenantId, id, `finding.${parsed.data.action}`, { findingId, reason: parsed.data.reason }]
      );
    }

    const updatedDoc = await client.query(
      `UPDATE documents d
       SET status = CASE
         WHEN d.status = 'needs_review' AND NOT EXISTS (
           SELECT 1 FROM validation_findings vf
           WHERE vf.document_id = d.id
             AND vf.result_id = d.current_result_id
             AND vf.status = 'open'
             AND vf.severity IN ('error', 'warning')
         ) THEN 'completed'
         ELSE d.status
       END
       WHERE d.id = $1 AND d.tenant_id = $2
       RETURNING d.status`,
      [id, auth.tenantId]
    );

    await client.query("COMMIT");
    return NextResponse.json(
      { ok: true, documentStatus: updatedDoc.rows[0]?.status ?? "needs_review" },
      { headers: { "X-Request-Id": requestId } }
    );
  } catch (error) {
    if (client) await client.query("ROLLBACK").catch(() => undefined);
    return handleApiError(error, requestId);
  } finally {
    client?.release();
  }
}

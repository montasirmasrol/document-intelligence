import { randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import { requireAuth } from "@/lib/auth";
import { apiError, assertUuid, handleApiError } from "@/lib/api";
import { readObject } from "@/lib/storage";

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
      "SELECT storage_key, original_filename, detected_mime FROM documents WHERE id = $1 AND tenant_id = $2",
      [id, auth.tenantId]
    );
    if (!rows[0]) {
      throw apiError("Document not found", 404, "NOT_FOUND");
    }

    const data = await readObject(rows[0].storage_key);
    const name = String(rows[0].original_filename).replace(/[\r\n"\\]/g, "_");
    return new Response(new Uint8Array(data), {
      headers: {
        "Content-Type": rows[0].detected_mime,
        "Content-Disposition": `inline; filename="${name}"`,
        "X-Content-Type-Options": "nosniff",
        "X-Request-Id": requestId,
      },
    });
  } catch (error) {
    return handleApiError(error, requestId);
  }
}

import { createHash, randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import type { PoolClient } from "pg";
import { db, getSchemaCapabilities } from "@/lib/db";
import { requireAuth } from "@/lib/auth";
import { apiError, escapeIlike, handleApiError } from "@/lib/api";
import { saveObject, deleteObject } from "@/lib/storage";
import { detectType } from "@/lib/documents/detect";

export const runtime = "nodejs";
const allowed = new Set([
  "pdf",
  "jpg",
  "jpeg",
  "png",
  "tif",
  "tiff",
  "xls",
  "xlsx",
  "csv",
]);

async function readBoundedRequest(request: Request, maxBytes: number) {
  const reader = request.body?.getReader();
  if (!reader) throw apiError("Upload body is empty", 400, "EMPTY_BODY");
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw apiError("Upload batch exceeds the total size limit", 413, "BATCH_TOO_LARGE");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return new Request(request.url, {
    method: "POST",
    headers: request.headers,
    body: Buffer.concat(chunks),
  });
}

export async function POST(request: Request) {
  const storedKeys: string[] = [];
  const requestId = randomUUID();
  let client: PoolClient | undefined;
  try {
    const auth = await requireAuth(request, "reviewer");
    const tenantId = auth.tenantId;

    const maxBatchBytes = Number(process.env.MAX_BATCH_BYTES ?? 104_857_600);
    const len = Number(request.headers.get("content-length") ?? 0);
    if (len > maxBatchBytes) {
      throw apiError("Upload batch exceeds the total size limit", 413, "BATCH_TOO_LARGE");
    }

    const form = await (await readBoundedRequest(request, maxBatchBytes)).formData();
    const files = form.getAll("files").filter((item): item is File => item instanceof File);
    if (!files.length) throw apiError("Select at least one file", 400, "NO_FILES");
    if (files.length > Number(process.env.MAX_BATCH_FILES ?? 20)) {
      throw apiError("Too many files in one batch", 413, "BATCH_TOO_LARGE");
    }

    const maxFile = Number(process.env.MAX_UPLOAD_BYTES ?? 52_428_800);
    let batchBytes = 0;
    const prepared: {
      file: File;
      bytes: Buffer;
      mime: string;
      type: string;
      digest: string;
    }[] = [];

    for (const file of files) {
      batchBytes += file.size;
      if (batchBytes > maxBatchBytes) {
        throw apiError("Upload batch exceeds the total size limit", 413, "BATCH_TOO_LARGE");
      }
      if (file.size > maxFile) {
        throw apiError(`${file.name} exceeds the per-file upload limit`, 413, "FILE_TOO_LARGE");
      }
      if (file.size === 0) {
        throw apiError(`${file.name} is empty (0 bytes)`, 400, "EMPTY_DOCUMENT");
      }
      const ext = file.name.toLowerCase().split(".").pop() ?? "";
      if (!allowed.has(ext)) {
        throw apiError(`${file.name} has an unsupported extension`, 415, "UNSUPPORTED_TYPE");
      }
      const bytes = Buffer.from(await file.arrayBuffer());
      let detected;
      try {
        detected = detectType(file.name, bytes);
      } catch (e) {
        throw apiError(
          e instanceof Error ? e.message : "Invalid file signature",
          415,
          "UNSUPPORTED_TYPE"
        );
      }
      prepared.push({
        file,
        bytes,
        mime: detected.mime,
        type: detected.type,
        digest: createHash("sha256").update(bytes).digest("hex"),
      });
    }

    const idem = request.headers.get("idempotency-key")?.trim();
    if (idem && (idem.length > 200 || /[\r\n]/.test(idem))) {
      throw apiError("Invalid Idempotency-Key", 400, "INVALID_IDEMPOTENCY_KEY");
    }
    const requestDigest = createHash("sha256")
      .update(prepared.map((x) => `${x.file.name}:${x.digest}`).join(":"))
      .digest("hex");

    client = await db.connect();
    const caps = await getSchemaCapabilities(client);
    await client.query("BEGIN");

    if (idem) {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        `${tenantId}:${idem}`,
      ]);
      const prev = await client.query(
        "SELECT request_sha256, response FROM upload_idempotency WHERE tenant_id=$1 AND idempotency_key=$2",
        [tenantId, idem]
      );
      if (prev.rowCount) {
        if (prev.rows[0].request_sha256 !== requestDigest) {
          throw apiError(
            "This Idempotency-Key was already used for a different upload",
            409,
            "IDEMPOTENCY_CONFLICT"
          );
        }
        await client.query("COMMIT");
        return NextResponse.json(prev.rows[0].response, {
          status: 202,
          headers: { "X-Request-Id": requestId },
        });
      }
    }

    const accepted = [];
    for (const item of prepared) {
      const key = `${tenantId}/${randomUUID()}.${item.type}`;
      await saveObject(key, item.bytes);
      storedKeys.push(key);

      const ins = caps.hasUsersAndActors
        ? await client.query(
            `INSERT INTO documents (tenant_id, uploaded_by, original_filename, storage_key, detected_mime, size_bytes, sha256, status)
             VALUES ($1,$2,$3,$4,$5,$6,$7,'queued')
             RETURNING id, status, uploaded_at`,
            [
              tenantId,
              auth.userId,
              item.file.name.slice(0, 255),
              key,
              item.mime,
              item.file.size,
              item.digest,
            ]
          )
        : await client.query(
            `INSERT INTO documents (tenant_id, original_filename, storage_key, detected_mime, size_bytes, sha256, status)
             VALUES ($1,$2,$3,$4,$5,$6,'queued')
             RETURNING id, status, uploaded_at`,
            [tenantId, item.file.name.slice(0, 255), key, item.mime, item.file.size, item.digest]
          );

      const doc = ins.rows[0];
      const attempt = await client.query(
        "INSERT INTO processing_attempts (tenant_id, document_id, attempt_number, status) VALUES ($1,$2,1,'queued') RETURNING id",
        [tenantId, doc.id]
      );
      await client.query(
        "INSERT INTO jobs (tenant_id, document_id, attempt_id) VALUES ($1,$2,$3)",
        [tenantId, doc.id, attempt.rows[0].id]
      );

      if (caps.hasUsersAndActors) {
        await client.query(
          "INSERT INTO audit_events (tenant_id, actor_user_id, document_id, event_type) VALUES ($1,$2,$3,'document.uploaded')",
          [tenantId, auth.userId, doc.id]
        );
      } else {
        await client.query(
          "INSERT INTO audit_events (tenant_id, document_id, event_type) VALUES ($1,$2,'document.uploaded')",
          [tenantId, doc.id]
        );
      }

      accepted.push({
        id: doc.id,
        filename: item.file.name,
        status: doc.status,
        uploadedAt: doc.uploaded_at,
        statusUrl: `/api/v1/documents/${doc.id}/status`,
      });
    }

    const response = { batchId: randomUUID(), documents: accepted };
    if (idem) {
      await client.query(
        "INSERT INTO upload_idempotency (tenant_id, idempotency_key, request_sha256, response) VALUES ($1,$2,$3,$4)",
        [tenantId, idem, requestDigest, response]
      );
    }
    await client.query("COMMIT");
    return NextResponse.json(response, {
      status: 202,
      headers: { "X-Request-Id": requestId },
    });
  } catch (error) {
    if (client) await client.query("ROLLBACK").catch(() => undefined);
    await Promise.all(storedKeys.map((key) => deleteObject(key).catch(() => undefined)));
    return handleApiError(error, requestId);
  } finally {
    client?.release();
  }
}

export async function GET(request: Request) {
  const requestId = randomUUID();
  try {
    const auth = await requireAuth(request, "viewer");
    const tenantId = auth.tenantId;

    const url = new URL(request.url);
    const q = url.searchParams.get("q")?.trim() || null;
    const status = url.searchParams.get("status")?.trim() || null;
    const supplier = url.searchParams.get("supplier")?.trim() || null;
    const invoiceNumber = url.searchParams.get("invoiceNumber")?.trim() || null;
    const dateFrom = url.searchParams.get("dateFrom")?.trim() || null;
    const dateTo = url.searchParams.get("dateTo")?.trim() || null;
    const severity = url.searchParams.get("severity")?.trim() || null;

    const validDate = (v: string | null) => {
      if (!v) return true;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
      const d = new Date(`${v}T00:00:00.000Z`);
      return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === v;
    };
    if (!validDate(dateFrom) || !validDate(dateTo)) {
      throw apiError(
        "Date filters must be real dates in YYYY-MM-DD format",
        400,
        "INVALID_DATE_FILTER"
      );
    }

    const limit = Math.min(
      100,
      Math.max(1, Math.trunc(Number(url.searchParams.get("limit") ?? 50)) || 50)
    );
    const offset = Math.min(
      100_000,
      Math.max(0, Math.trunc(Number(url.searchParams.get("offset") ?? 0)) || 0)
    );

    const values: unknown[] = [tenantId];
    const conditions = ["d.tenant_id = $1"];

    if (status) {
      values.push(status);
      conditions.push(`d.status = $${values.length}`);
    }
    if (supplier) {
      values.push(`%${escapeIlike(supplier)}%`);
      conditions.push(`r.supplier_name ILIKE $${values.length} ESCAPE '\\'`);
    }
    if (invoiceNumber) {
      values.push(`%${escapeIlike(invoiceNumber)}%`);
      conditions.push(`r.invoice_number ILIKE $${values.length} ESCAPE '\\'`);
    }
    if (dateFrom) {
      values.push(dateFrom);
      conditions.push(`r.invoice_date >= $${values.length}::date`);
    }
    if (dateTo) {
      values.push(dateTo);
      conditions.push(`r.invoice_date <= $${values.length}::date`);
    }
    if (severity) {
      values.push(severity);
      conditions.push(
        `EXISTS (SELECT 1 FROM validation_findings vf WHERE vf.document_id = d.id AND vf.result_id = d.current_result_id AND vf.status = 'open' AND vf.severity = $${values.length})`
      );
    }
    if (q) {
      values.push(`%${escapeIlike(q)}%`);
      const like = values.length;
      values.push(q);
      const ts = values.length;
      conditions.push(
        `(d.original_filename ILIKE $${like} ESCAPE '\\' OR r.invoice_number ILIKE $${like} ESCAPE '\\' OR r.supplier_name ILIKE $${like} ESCAPE '\\' OR r.customer_name ILIKE $${like} ESCAPE '\\' OR EXISTS (SELECT 1 FROM document_pages sp WHERE sp.document_id = d.id AND sp.search_vector @@ websearch_to_tsquery('simple', $${ts})))`
      );
    }

    const where = conditions.join(" AND ");
    const count = await db.query(
      `SELECT count(*)::int AS total
       FROM documents d
       LEFT JOIN extraction_results r ON r.id = d.current_result_id
       WHERE ${where}`,
      values
    );

    const paged = [...values, limit, offset];
    const rows = await db.query(
      `SELECT d.id, d.original_filename, d.detected_mime, d.status, d.size_bytes, d.uploaded_at,
              d.page_count, d.progress_done, d.progress_total, d.failure_code, d.failure_message,
              r.invoice_number, r.invoice_date::text AS invoice_date, r.supplier_name, r.customer_name,
              r.total_amount, r.currency, r.provider, r.overall_confidence,
              (SELECT count(*)::int FROM validation_findings f WHERE f.document_id = d.id AND f.result_id = d.current_result_id AND f.status = 'open') AS finding_count
       FROM documents d
       LEFT JOIN extraction_results r ON r.id = d.current_result_id
       WHERE ${where}
       ORDER BY d.uploaded_at DESC
       LIMIT $${paged.length - 1} OFFSET $${paged.length}`,
      paged
    );

    return NextResponse.json(
      { documents: rows.rows, total: count.rows[0].total, limit, offset },
      { headers: { "X-Request-Id": requestId } }
    );
  } catch (error) {
    return handleApiError(error, requestId);
  }
}

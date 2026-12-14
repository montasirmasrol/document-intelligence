import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string | null | undefined): value is string {
  return typeof value === "string" && UUID_REGEX.test(value);
}

export function assertUuid(value: string | null | undefined, label = "id"): string {
  if (!isUuid(value)) {
    throw apiError(`Invalid UUID parameter for ${label}`, 400, "INVALID_ID");
  }
  return value;
}

export function escapeIlike(input: string): string {
  return input.replace(/[\\%_]/g, "\\$&");
}

export function apiError(
  message: string,
  status = 400,
  code = "BAD_REQUEST",
  details?: unknown
): Error & { status: number; code: string; details?: unknown } {
  return Object.assign(new Error(message), { status, code, details });
}

export function handleApiError(error: unknown, requestId: string = randomUUID()): NextResponse {
  const err = error as {
    status?: number;
    code?: string;
    message?: string;
    details?: unknown;
  };

  // Map common Postgres & Node filesystem error codes cleanly
  if (err?.code === "22P02") {
    return NextResponse.json(
      {
        error: {
          code: "INVALID_ID",
          message: "Malformed identifier format",
          requestId,
        },
        requestId,
      },
      { status: 400, headers: { "X-Request-Id": requestId } }
    );
  }

  if (err?.code === "22003") {
    return NextResponse.json(
      {
        error: {
          code: "INVALID_AMOUNT",
          message: "Numeric value exceeds supported precision bounds",
          requestId,
        },
        requestId,
      },
      { status: 400, headers: { "X-Request-Id": requestId } }
    );
  }

  if (err?.code === "ENOENT") {
    return NextResponse.json(
      {
        error: {
          code: "FILE_NOT_FOUND",
          message: "Stored source document file could not be found",
          requestId,
        },
        requestId,
      },
      { status: 404, headers: { "X-Request-Id": requestId } }
    );
  }

  const status =
    typeof err?.status === "number" && err.status >= 400 && err.status < 600
      ? err.status
      : 500;
  const code =
    typeof err?.code === "string" && /^[A-Z0-9_]+$/.test(err.code)
      ? err.code
      : status === 500
      ? "INTERNAL_ERROR"
      : "REQUEST_FAILED";
  const message =
    status === 500
      ? "An unexpected server error occurred"
      : err instanceof Error
      ? err.message
      : "Request failed";

  if (status === 500) {
    console.error(JSON.stringify({ event: "api.error", requestId, error: String(error) }));
  }

  return NextResponse.json(
    {
      error: {
        code,
        message,
        ...(err?.details !== undefined ? { details: err.details } : {}),
        requestId,
      },
      requestId,
    },
    { status, headers: { "X-Request-Id": requestId } }
  );
}

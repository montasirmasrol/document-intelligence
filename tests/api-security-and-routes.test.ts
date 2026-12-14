import { afterEach, describe, expect, it } from "vitest";
import { assertUuid, escapeIlike, handleApiError } from "@/lib/api";
import { requireAuth } from "@/lib/auth";
import { GET as getDocumentById } from "@/app/api/v1/documents/[id]/route";
import { POST as uploadDocumentsRoute } from "@/app/api/v1/documents/route";
import { PATCH as patchResultRoute } from "@/app/api/v1/documents/[id]/result/route";
import { GET as searchRoute } from "@/app/api/v1/search/route";
import { POST as resolveFindingRoute } from "@/app/api/v1/documents/[id]/findings/[findingId]/resolve/route";

describe("API input validation, error envelopes, and authentication RBAC", () => {
  const originalAuthMode = process.env.AUTH_MODE;
  const originalAdminToken = process.env.API_AUTH_TOKEN;
  const originalViewerToken = process.env.API_VIEWER_TOKEN;

  afterEach(() => {
    process.env.AUTH_MODE = originalAuthMode;
    process.env.API_AUTH_TOKEN = originalAdminToken;
    process.env.API_VIEWER_TOKEN = originalViewerToken;
  });

  it("validates UUID parameters and escapes ILIKE wildcards", () => {
    expect(() => assertUuid("not-a-uuid", "document id")).toThrow(/Invalid UUID/);
    expect(assertUuid("00000000-0000-4000-8000-000000000001")).toBe(
      "00000000-0000-4000-8000-000000000001"
    );
    expect(escapeIlike("100%_test\\val")).toBe("100\\%\\_test\\\\val");
  });

  it("maps Postgres 22P02, 22003, and filesystem ENOENT errors to safe HTTP status codes", async () => {
    const badUuidRes = handleApiError({ code: "22P02" }, "req-1");
    expect(badUuidRes.status).toBe(400);
    expect((await badUuidRes.json()).error.code).toBe("INVALID_ID");

    const overflowRes = handleApiError({ code: "22003" }, "req-2");
    expect(overflowRes.status).toBe(400);
    expect((await overflowRes.json()).error.code).toBe("INVALID_AMOUNT");

    const missingFileRes = handleApiError({ code: "ENOENT" }, "req-3");
    expect(missingFileRes.status).toBe(404);
    expect((await missingFileRes.json()).error.code).toBe("FILE_NOT_FOUND");
  });

  it("returns 400 INVALID_ID with X-Request-Id instead of 500 on malformed route UUIDs", async () => {
    process.env.AUTH_MODE = "dev";
    const res = await getDocumentById(new Request("http://localhost/api/v1/documents/invalid-id"), {
      params: Promise.resolve({ id: "invalid-id" }),
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("X-Request-Id")).toBeTruthy();
    const payload = await res.json();
    expect(payload.error.code).toBe("INVALID_ID");

    const findingRes = await resolveFindingRoute(
      new Request("http://localhost/api/v1/documents/bad/findings/bad/resolve", { method: "POST" }),
      { params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000001", findingId: "bad" }) }
    );
    expect(findingRes.status).toBe(400);
  });

  it("enforces token authentication and viewer/reviewer role boundaries when AUTH_MODE=token", async () => {
    process.env.AUTH_MODE = "token";
    process.env.API_AUTH_TOKEN = "secret-admin-key";
    process.env.API_VIEWER_TOKEN = "secret-viewer-key";

    await expect(
      requireAuth(new Request("http://localhost/api/v1/documents"), "viewer")
    ).rejects.toMatchObject({ status: 401, code: "UNAUTHORIZED" });

    const viewerReq = new Request("http://localhost/api/v1/documents", {
      headers: { Authorization: "Bearer secret-viewer-key" },
    });
    const viewerAuth = await requireAuth(viewerReq, "viewer");
    expect(viewerAuth.role).toBe("viewer");

    await expect(requireAuth(viewerReq, "reviewer")).rejects.toMatchObject({
      status: 403,
      code: "FORBIDDEN",
    });

    const adminReq = new Request("http://localhost/api/v1/documents", {
      headers: { "X-API-Key": "secret-admin-key" },
    });
    const adminAuth = await requireAuth(adminReq, "admin");
    expect(adminAuth.role).toBe("admin");
  });

  it("rejects spoofed file uploads with 415, unknown PATCH fields with 400, and handles empty search queries cleanly", async () => {
    process.env.AUTH_MODE = "dev";

    // 1. Spoofed PDF upload -> 415 UNSUPPORTED_TYPE before touching DB
    const spoofForm = new FormData();
    spoofForm.append(
      "files",
      new File([Buffer.from("not-a-valid-pdf")], "spoofed.pdf", {
        type: "application/pdf",
      })
    );
    const uploadRes = await uploadDocumentsRoute(
      new Request("http://localhost/api/v1/documents", {
        method: "POST",
        body: spoofForm,
      })
    );
    expect(uploadRes.status).toBe(415);
    expect((await uploadRes.json()).error.code).toBe("UNSUPPORTED_TYPE");

    // 2. Unknown property in PATCH /result -> 400 INVALID_BODY
    const patchRes = await patchResultRoute(
      new Request("http://localhost/api/v1/documents/00000000-0000-4000-8000-000000000001/result", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ unexpected_field: "bad" }),
      }),
      { params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000001" }) }
    );
    expect(patchRes.status).toBe(400);
    expect((await patchRes.json()).error.code).toBe("INVALID_BODY");

    // 3. Empty search query -> 200 { results: [] }
    const searchRes = await searchRoute(
      new Request("http://localhost/api/v1/search?q=&mode=hybrid")
    );
    expect(searchRes.status).toBe(200);
    expect(await searchRes.json()).toMatchObject({ results: [], mode: "hybrid" });
  });
});

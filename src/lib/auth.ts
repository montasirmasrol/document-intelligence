import { createHash, timingSafeEqual } from "node:crypto";
import { db } from "./db";

export type UserRole = "viewer" | "reviewer" | "admin";

export type AuthContext = {
  tenantId: string;
  userId: string | null;
  role: UserRole;
  email: string;
};

export const DEV_TENANT_ID = "00000000-0000-4000-8000-000000000001";
export const DEV_USER_ID = "00000000-0000-4000-8000-000000000010";

const ROLE_RANK: Record<UserRole, number> = {
  viewer: 1,
  reviewer: 2,
  admin: 3,
};

function safeCompare(a: string, b: string): boolean {
  const hashA = createHash("sha256").update(a).digest();
  const hashB = createHash("sha256").update(b).digest();
  return timingSafeEqual(hashA, hashB);
}

function extractBearerOrApiKey(request: Request): string | null {
  const authHeader = request.headers.get("authorization");
  if (authHeader && /^Bearer\s+\S+/i.test(authHeader)) {
    return authHeader.replace(/^Bearer\s+/i, "").trim();
  }
  const apiKey = request.headers.get("x-api-key")?.trim();
  if (apiKey) return apiKey;
  return null;
}

export async function requireAuth(
  request: Request,
  minRole: UserRole = "viewer"
): Promise<AuthContext> {
  const rawMode = (process.env.AUTH_MODE ?? "dev").trim().toLowerCase();
  const isProd = process.env.NODE_ENV === "production";
  const allowDevInProd = process.env.ALLOW_DEV_AUTH_IN_PRODUCTION === "true";

  const token = extractBearerOrApiKey(request);

  // If an explicit token is supplied or AUTH_MODE=token (or production without explicit dev opt-in)
  const enforceToken = rawMode === "token" || (isProd && !allowDevInProd) || Boolean(token && process.env.API_AUTH_TOKEN);

  if (!enforceToken && rawMode === "dev") {
    const devRoleHeader = request.headers.get("x-dev-role")?.toLowerCase() as UserRole | undefined;
    const devTenantHeader = request.headers.get("x-dev-tenant-id")?.trim();
    const role: UserRole =
      devRoleHeader && devRoleHeader in ROLE_RANK ? devRoleHeader : "admin";
    const tenantId =
      devTenantHeader && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(devTenantHeader)
        ? devTenantHeader
        : DEV_TENANT_ID;

    if (ROLE_RANK[role] < ROLE_RANK[minRole]) {
      throw Object.assign(
        new Error(`Insufficient permissions: requires ${minRole} role`),
        { status: 403, code: "FORBIDDEN" }
      );
    }

    return {
      tenantId,
      userId: tenantId === DEV_TENANT_ID ? DEV_USER_ID : null,
      role,
      email: "dev@ledgerlens.local",
    };
  }

  if (!token) {
    throw Object.assign(
      new Error("Authentication required: provide Authorization: Bearer <token> or X-API-Key"),
      { status: 401, code: "UNAUTHORIZED" }
    );
  }

  // 1. Check environment-configured tokens first
  const envTokens: [string | undefined, UserRole][] = [
    [process.env.API_AUTH_TOKEN, "admin"],
    [process.env.API_REVIEWER_TOKEN, "reviewer"],
    [process.env.API_VIEWER_TOKEN, "viewer"],
  ];

  for (const [configured, assignedRole] of envTokens) {
    if (configured && safeCompare(token, configured)) {
      if (ROLE_RANK[assignedRole] < ROLE_RANK[minRole]) {
        throw Object.assign(
          new Error(`Insufficient permissions: requires ${minRole} role`),
          { status: 403, code: "FORBIDDEN" }
        );
      }
      return {
        tenantId: process.env.DEFAULT_TENANT_ID ?? DEV_TENANT_ID,
        userId: null,
        role: assignedRole,
        email: `${assignedRole}@token.local`,
      };
    }
  }

  // 2. Check database `users.api_token_hash`
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const { rows } = await db.query(
    "SELECT id, tenant_id, email, role FROM users WHERE api_token_hash = $1 LIMIT 1",
    [tokenHash]
  );

  if (!rows[0]) {
    throw Object.assign(new Error("Invalid authentication credentials"), {
      status: 401,
      code: "UNAUTHORIZED",
    });
  }

  const userRole = rows[0].role as UserRole;
  if (ROLE_RANK[userRole] < ROLE_RANK[minRole]) {
    throw Object.assign(
      new Error(`Insufficient permissions: requires ${minRole} role`),
      { status: 403, code: "FORBIDDEN" }
    );
  }

  return {
    tenantId: rows[0].tenant_id,
    userId: rows[0].id,
    role: userRole,
    email: rows[0].email,
  };
}

import { Pool, type QueryResultRow } from "pg";

const globalForPg = globalThis as unknown as {
  pgPool?: Pool;
  schemaCaps?: { hasUsersAndActors: boolean; hasCrossVerify: boolean; hasEmbeddings: boolean };
};

function createPool(): Pool {
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: Number(process.env.PG_POOL_MAX ?? 10),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 15_000,
  });

  // Prevent idle cloud-Postgres disconnects (e.g., Neon/Supabase idle scale-down) from crashing Node.js
  pool.on("error", (err) => {
    console.warn(
      JSON.stringify({
        event: "pg.pool.idle_client_error",
        code: (err as { code?: string })?.code ?? "UNKNOWN",
        message: err.message,
      })
    );
  });

  return pool;
}

export const db = globalForPg.pgPool ?? createPool();

if (process.env.NODE_ENV !== "production") {
  globalForPg.pgPool = db;
}

export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<{ rows: R[]; rowCount: number | null }>;
}

export async function getSchemaCapabilities(client: Queryable = db) {
  if (globalForPg.schemaCaps) return globalForPg.schemaCaps;
  const { rows } = await client.query<{
    users_tbl: string | null;
    cv_tbl: string | null;
    emb_tbl: string | null;
    uploaded_by_col: number | null;
  }>(
    `SELECT
       to_regclass('public.users')::text AS users_tbl,
       to_regclass('public.cross_verifications')::text AS cv_tbl,
       to_regclass('public.document_embeddings')::text AS emb_tbl,
       (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='documents' AND column_name='uploaded_by' LIMIT 1)::int AS uploaded_by_col`
  );
  const row = rows[0];
  const caps = {
    hasUsersAndActors: Boolean(row?.users_tbl && row?.uploaded_by_col),
    hasCrossVerify: Boolean(row?.cv_tbl),
    hasEmbeddings: Boolean(row?.emb_tbl),
  };
  if (caps.hasUsersAndActors && caps.hasCrossVerify && caps.hasEmbeddings) {
    globalForPg.schemaCaps = caps;
  }
  return caps;
}

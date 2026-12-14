import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { db, getSchemaCapabilities } from "@/lib/db";
import { requireAuth } from "@/lib/auth";
import { escapeIlike, handleApiError } from "@/lib/api";
import {
  getEmbeddingProvider,
  localSemanticEmbeddingProvider,
} from "@/lib/search/embeddings";

type SearchMode = "keyword" | "semantic" | "hybrid";

type SearchHit = {
  id: string;
  original_filename: string;
  status: string;
  supplier_name: string | null;
  invoice_number: string | null;
  invoice_date: string | null;
  total_amount: string | null;
  currency: string | null;
  page_number: number | null;
  text_source: string | null;
  snippet: string;
  score: number;
  match_type: "keyword" | "semantic" | "hybrid";
};

export async function GET(request: Request) {
  const requestId = randomUUID();
  try {
    const auth = await requireAuth(request, "viewer");
    const tenantId = auth.tenantId;

    const u = new URL(request.url);
    const q = u.searchParams.get("q")?.trim() ?? "";
    const rawMode = (u.searchParams.get("mode") ?? "hybrid").toLowerCase();
    const mode: SearchMode =
      rawMode === "keyword" || rawMode === "semantic" ? rawMode : "hybrid";
    const statusFilter = u.searchParams.get("status")?.trim() || null;
    const limit = Math.min(100, Math.max(1, Number(u.searchParams.get("limit") ?? 25) || 25));

    if (!q) {
      return NextResponse.json(
        { results: [], mode, query: "" },
        { headers: { "X-Request-Id": requestId } }
      );
    }

    const caps = await getSchemaCapabilities();
    const hitMap = new Map<string, SearchHit>();

    // 1. Keyword search (PostgreSQL full-text `tsvector` + exact invoice/supplier field match)
    if (mode === "keyword" || mode === "hybrid" || !caps.hasEmbeddings) {
      const params: unknown[] = [tenantId, q, `%${escapeIlike(q)}%`, limit];
      const statusClause = statusFilter ? `AND d.status = $5` : "";
      if (statusFilter) params.push(statusFilter);

      const kwRows = await db.query(
        `SELECT d.id, d.original_filename, d.status,
                r.supplier_name, r.invoice_number, r.invoice_date::text AS invoice_date,
                r.total_amount, trim(r.currency) AS currency,
                p.page_number, p.text_source,
                CASE
                  WHEN p.search_vector @@ websearch_to_tsquery('simple', $2)
                    THEN ts_headline('simple', p.text_content, websearch_to_tsquery('simple', $2), 'MaxFragments=2, MinWords=5, MaxWords=22')
                  ELSE left(coalesce(p.text_content, ''), 180)
                END AS snippet,
                (
                  CASE WHEN p.search_vector @@ websearch_to_tsquery('simple', $2)
                    THEN ts_rank_cd(p.search_vector, websearch_to_tsquery('simple', $2))
                    ELSE 0
                  END
                  + CASE WHEN r.invoice_number ILIKE $3 ESCAPE '\\' THEN 0.85 ELSE 0 END
                  + CASE WHEN r.supplier_name ILIKE $3 ESCAPE '\\' THEN 0.65 ELSE 0 END
                  + CASE WHEN d.original_filename ILIKE $3 ESCAPE '\\' THEN 0.45 ELSE 0 END
                ) AS kw_score
         FROM documents d
         LEFT JOIN extraction_results r ON r.id = d.current_result_id
         LEFT JOIN LATERAL (
           SELECT sp.page_number, sp.text_source, sp.text_content, sp.search_vector
           FROM document_pages sp
           WHERE sp.document_id = d.id
           ORDER BY (sp.search_vector @@ websearch_to_tsquery('simple', $2)) DESC, sp.page_number ASC
           LIMIT 1
         ) p ON true
         WHERE d.tenant_id = $1
           ${statusClause}
           AND (
             (p.search_vector IS NOT NULL AND p.search_vector @@ websearch_to_tsquery('simple', $2))
             OR d.original_filename ILIKE $3 ESCAPE '\\'
             OR r.invoice_number ILIKE $3 ESCAPE '\\'
             OR r.supplier_name ILIKE $3 ESCAPE '\\'
             OR r.customer_name ILIKE $3 ESCAPE '\\'
           )
         ORDER BY kw_score DESC, d.uploaded_at DESC
         LIMIT $4`,
        params
      );

      for (const row of kwRows.rows) {
        hitMap.set(row.id, {
          id: row.id,
          original_filename: row.original_filename,
          status: row.status,
          supplier_name: row.supplier_name,
          invoice_number: row.invoice_number,
          invoice_date: row.invoice_date,
          total_amount: row.total_amount,
          currency: row.currency,
          page_number: row.page_number ?? 1,
          text_source: row.text_source ?? "metadata",
          snippet: row.snippet || `${row.supplier_name ?? ""} ${row.invoice_number ?? ""}`.trim(),
          score: Math.min(1, Math.max(0.1, Number(row.kw_score ?? 0.5))),
          match_type: "keyword",
        });
      }
    }

    // 2. Semantic Vector Similarity Search (`document_embeddings` + `vector_dot_product`)
    if ((mode === "semantic" || mode === "hybrid") && caps.hasEmbeddings) {
      const provider = getEmbeddingProvider();
      const candidateVectors: number[][] = [];
      try {
        const primaryVec = await provider.embed(q);
        candidateVectors.push(primaryVec);
      } catch {
        // Fallback to deterministic local 256-dim vector if remote embedding API fails
      }
      // Also query 256-dim local vectors if primary provider uses 768/1536 dims so pre-existing documents remain searchable
      if (!candidateVectors.some((v) => v.length === localSemanticEmbeddingProvider.dimensions)) {
        candidateVectors.push(await localSemanticEmbeddingProvider.embed(q));
      }

      const allSemRows: {
        id: string;
        original_filename: string;
        status: string;
        supplier_name: string | null;
        invoice_number: string | null;
        invoice_date: string | null;
        total_amount: string | null;
        currency: string | null;
        chunk_index: number;
        snippet: string;
        similarity: number;
      }[] = [];

      for (const queryVector of candidateVectors) {
        const semParams: unknown[] = [tenantId, queryVector, queryVector.length];
        const statusClause = statusFilter ? `AND d.status = $4` : "";
        if (statusFilter) semParams.push(statusFilter);

        const semRows = await db.query(
          `SELECT DISTINCT ON (d.id)
                  d.id, d.original_filename, d.status,
                  r.supplier_name, r.invoice_number, r.invoice_date::text AS invoice_date,
                  r.total_amount, trim(r.currency) AS currency,
                  e.chunk_index, left(e.chunk_text, 220) AS snippet,
                  vector_dot_product(e.embedding, $2::real[]) AS similarity
           FROM document_embeddings e
           JOIN documents d ON d.id = e.document_id
           LEFT JOIN extraction_results r ON r.id = d.current_result_id
           WHERE e.tenant_id = $1
             AND e.dimensions = $3
             ${statusClause}
             AND vector_dot_product(e.embedding, $2::real[]) > 0.08
           ORDER BY d.id, similarity DESC`,
          semParams
        );
        allSemRows.push(...semRows.rows);
      }

      const sortedSem = allSemRows.sort(
        (a, b) => Number(b.similarity) - Number(a.similarity)
      );

      const seenSemDocs = new Set<string>();
      for (const row of sortedSem) {
        if (seenSemDocs.has(row.id)) continue;
        seenSemDocs.add(row.id);
        if (seenSemDocs.size > limit) break;
        const sim = Math.round(Number(row.similarity) * 1000) / 1000;
        const existing = hitMap.get(row.id);
        if (existing) {
          existing.score = Math.round(Math.min(1, existing.score * 0.55 + sim * 0.65) * 1000) / 1000;
          existing.match_type = "hybrid";
        } else {
          hitMap.set(row.id, {
            id: row.id,
            original_filename: row.original_filename,
            status: row.status,
            supplier_name: row.supplier_name,
            invoice_number: row.invoice_number,
            invoice_date: row.invoice_date,
            total_amount: row.total_amount,
            currency: row.currency,
            page_number: Number(row.chunk_index ?? 0) + 1,
            text_source: "semantic_vector",
            snippet: row.snippet,
            score: sim,
            match_type: "semantic",
          });
        }
      }
    }

    const results = Array.from(hitMap.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    return NextResponse.json(
      { results, mode, query: q, total: results.length },
      { headers: { "X-Request-Id": requestId } }
    );
  } catch (error) {
    return handleApiError(error, requestId);
  }
}

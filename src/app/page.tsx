"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent, DragEvent, FormEvent } from "react";

type DocumentRow = {
  id: string;
  original_filename: string;
  detected_mime?: string;
  status: string;
  size_bytes: number;
  uploaded_at: string;
  page_count?: number | null;
  progress_done: number;
  progress_total: number | null;
  failure_code?: string | null;
  failure_message: string | null;
  invoice_number: string | null;
  invoice_date: string | null;
  supplier_name: string | null;
  customer_name?: string | null;
  total_amount: string | null;
  currency: string | null;
  provider?: string | null;
  overall_confidence?: string | null;
  finding_count: number;
};

type PageText = {
  number: number;
  source: string;
  text: string;
  confidence?: string | number | null;
};

type Finding = {
  id: string;
  code: string;
  severity: "info" | "warning" | "error";
  fieldPath: string | null;
  message: string;
  expected?: unknown;
  observed?: unknown;
};

type LineItemRow = {
  description: string;
  quantity: string;
  unitPrice: string;
  amount: string;
};

type CrossVerificationItem = {
  id: string;
  comparisonKind: "pdf_pdf" | "pdf_excel" | "doc_doc";
  status: "verified" | "mismatch" | "duplicate";
  invoiceNumber: string;
  targetDocumentId: string;
  counterpartFilename: string | null;
  discrepancies: { field: string; expected: unknown; observed: unknown; message: string }[];
};

type AttemptRow = {
  id: string;
  attempt_number: number;
  status: string;
  stage: string;
  started_at: string | null;
  finished_at: string | null;
  duration_ms: number | null;
  pages_processed: number;
  error_code: string | null;
  error_message: string | null;
  retryable: boolean;
};

type SearchResultItem = {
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

type Detail = DocumentRow & {
  result_id: string | null;
  revision: number | null;
  customer_name: string | null;
  subtotal: string | null;
  tax_amount: string | null;
  model?: string | null;
  raw_json: Record<string, unknown> | null;
  line_items?: {
    id?: string;
    lineNumber?: number;
    description: string | null;
    quantity: string | number | null;
    unitPrice: string | number | null;
    amount: string | number | null;
  }[];
  cross_verifications?: CrossVerificationItem[];
  findings: Finding[];
  pages: PageText[];
};

const money = (value: string | number | null | undefined, currency: string | null | undefined) =>
  value == null || value === ""
    ? "—"
    : `${(currency ?? "").trim()} ${Number(value).toFixed(2)}`.trim();

export default function Home() {
  const [documents, setDocuments] = useState<DocumentRow[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);

  // Search & filter state
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [searchMode, setSearchMode] = useState<"filter" | "hybrid" | "semantic" | "keyword">(
    "filter"
  );
  const [searchHits, setSearchHits] = useState<SearchResultItem[]>([]);
  const [searching, setSearching] = useState(false);

  const [statusFilter, setStatusFilter] = useState("");
  const [severityFilter, setSeverityFilter] = useState("");
  const [supplierFilter, setSupplierFilter] = useState("");
  const [invoiceFilter, setInvoiceFilter] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");

  // Selected document detail state
  const [selected, setSelected] = useState<Detail | null>(null);
  const [lineItemsDraft, setLineItemsDraft] = useState<LineItemRow[]>([]);
  const [pageOffset, setPageOffset] = useState(0);
  const [pageTotal, setPageTotal] = useState(0);
  const [rightTab, setRightTab] = useState<"text" | "attempts">("text");
  const [attempts, setAttempts] = useState<AttemptRow[]>([]);

  // Finding inline resolution state
  const [activeFindingId, setActiveFindingId] = useState<string | null>(null);
  const [findingReason, setFindingReason] = useState("");

  // Operation & feedback states
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reprocessing, setReprocessing] = useState(false);
  const [apiErrorBanner, setApiErrorBanner] = useState("");
  const [toast, setToast] = useState("");
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = useCallback((msg: string, ms = 4000) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast(msg);
    toastTimerRef.current = setTimeout(() => setToast(""), ms);
  }, []);

  // Debounce text input so typing doesn't fire concurrent unfiltered requests on every keystroke
  useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(query.trim()), 260);
    return () => clearTimeout(t);
  }, [query]);

  const syncLineItemsDraft = useCallback((doc: Detail) => {
    const rawItems =
      doc.line_items && doc.line_items.length > 0
        ? doc.line_items
        : Array.isArray(doc.raw_json?.lineItems)
        ? (doc.raw_json.lineItems as Detail["line_items"])
        : [];
    setLineItemsDraft(
      (rawItems ?? []).map((li) => ({
        description: li?.description ?? "",
        quantity: li?.quantity == null ? "" : String(Number(li.quantity)),
        unitPrice: li?.unitPrice == null ? "" : String(Number(li.unitPrice)),
        amount: li?.amount == null ? "" : String(Number(li.amount)),
      }))
    );
  }, []);

  const loadPages = useCallback(async (id: string, nextOffset: number) => {
    const res = await fetch(`/api/v1/documents/${id}/pages?limit=10&offset=${nextOffset}`);
    if (res.ok) {
      const data = await res.json();
      setPageTotal(data.total ?? 0);
      setPageOffset(data.offset ?? 0);
      return (data.pages ?? []) as PageText[];
    }
    return [];
  }, []);

  const loadAttempts = useCallback(async (id: string) => {
    const res = await fetch(`/api/v1/documents/${id}/attempts`);
    if (res.ok) {
      const data = await res.json();
      setAttempts(data.attempts ?? []);
    }
  }, []);

  const openDocument = useCallback(
    async (id: string, keepPageOffset = false) => {
      try {
        const targetOffset = keepPageOffset ? pageOffset : 0;
        const [detailRes, pages] = await Promise.all([
          fetch(`/api/v1/documents/${id}`),
          loadPages(id, targetOffset),
        ]);
        if (!detailRes.ok) {
          const err = await detailRes.json().catch(() => ({}));
          showToast(err.error?.message ?? "Could not load document detail");
          return;
        }
        const data = await detailRes.json();
        const fullDoc: Detail = { ...data.document, pages };
        setSelected(fullDoc);
        syncLineItemsDraft(fullDoc);
        void loadAttempts(id);
      } catch {
        showToast("Network error while loading document detail");
      }
    },
    [loadAttempts, loadPages, pageOffset, showToast, syncLineItemsDraft]
  );

  const refreshList = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const params = new URLSearchParams({
          limit: "25",
          offset: String(offset),
        });
        if (searchMode === "filter" && debouncedQuery) params.set("q", debouncedQuery);
        if (statusFilter) params.set("status", statusFilter);
        if (severityFilter) params.set("severity", severityFilter);
        if (supplierFilter.trim()) params.set("supplier", supplierFilter.trim());
        if (invoiceFilter.trim()) params.set("invoiceNumber", invoiceFilter.trim());
        if (dateFrom) params.set("dateFrom", dateFrom);
        if (dateTo) params.set("dateTo", dateTo);

        const res = await fetch(`/api/v1/documents?${params.toString()}`, { signal });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          setApiErrorBanner(err.error?.message ?? `API returned HTTP ${res.status}`);
          return;
        }
        setApiErrorBanner("");
        const data = await res.json();
        setDocuments(data.documents ?? []);
        setTotal(data.total ?? data.documents?.length ?? 0);
      } catch (err) {
        if ((err as { name?: string })?.name === "AbortError") return;
        setApiErrorBanner("Unable to reach backend API. Verify PostgreSQL and dev server status.");
      }
    },
    [
      dateFrom,
      dateTo,
      debouncedQuery,
      invoiceFilter,
      offset,
      searchMode,
      severityFilter,
      statusFilter,
      supplierFilter,
    ]
  );

  // Run `/api/v1/search` when user selects Hybrid, Semantic, or Keyword snippet search mode
  useEffect(() => {
    if (searchMode === "filter" || !debouncedQuery) {
      const clearTimer = setTimeout(() => {
        setSearchHits([]);
        setSearching(false);
      }, 0);
      return () => clearTimeout(clearTimer);
    }
    const controller = new AbortController();
    const runSearch = async () => {
      setSearching(true);
      try {
        const params = new URLSearchParams({
          q: debouncedQuery,
          mode: searchMode,
          limit: "20",
        });
        if (statusFilter) params.set("status", statusFilter);
        const res = await fetch(`/api/v1/search?${params.toString()}`, {
          signal: controller.signal,
        });
        if (res.ok) {
          const data = await res.json();
          setSearchHits(data.results ?? []);
        }
      } catch {
        // Ignore aborted search requests
      } finally {
        setSearching(false);
      }
    };
    void runSearch();
    return () => controller.abort();
  }, [debouncedQuery, searchMode, statusFilter]);

  // Poll document list, and ONLY auto-refresh `selected` detail while `selected` is actively `queued` or `processing`
  // so an open review form is never overwritten while a reviewer is typing corrections!
  const selectedStatus = selected?.status;
  const selectedId = selected?.id;
  useEffect(() => {
    const controller = new AbortController();
    const initial = setTimeout(() => {
      void refreshList(controller.signal);
    }, 0);

    const timer = setInterval(() => {
      void refreshList();
      if (selectedId && (selectedStatus === "queued" || selectedStatus === "processing")) {
        void openDocument(selectedId, true);
      }
    }, 3500);

    return () => {
      clearTimeout(initial);
      clearInterval(timer);
      controller.abort();
    };
  }, [openDocument, refreshList, selectedId, selectedStatus]);

  const uploadFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (!files.length) return;
    setUploading(true);
    const form = new FormData();
    files.forEach((f) => form.append("files", f));
    try {
      const res = await fetch("/api/v1/documents", {
        method: "POST",
        headers: { "Idempotency-Key": crypto.randomUUID() },
        body: form,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message ?? "Upload failed");
      showToast(
        `${data.documents.length} document${data.documents.length === 1 ? "" : "s"} queued (Batch ${String(data.batchId).slice(0, 8)})`
      );
      await refreshList();
    } catch (error) {
      showToast(error instanceof Error ? error.message : "Upload failed");
    } finally {
      setUploading(false);
    }
  };

  const handleFileInput = async (event: ChangeEvent<HTMLInputElement>) => {
    if (event.target.files?.length) {
      await uploadFiles(event.target.files);
      event.target.value = "";
    }
  };

  const handleDrop = async (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    setDragging(false);
    if (!uploading && event.dataTransfer.files?.length) {
      await uploadFiles(event.dataTransfer.files);
    }
  };

  const stats = useMemo(
    () => ({
      total,
      processing: documents.filter((d) => ["queued", "processing"].includes(d.status)).length,
      review: documents.filter((d) => d.status === "needs_review").length,
      completed: documents.filter((d) => d.status === "completed").length,
    }),
    [documents, total]
  );

  const saveCorrections = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selected || saving) return;
    setSaving(true);
    try {
      const entries = Object.fromEntries(new FormData(event.currentTarget).entries());
      const payload = {
        ...entries,
        line_items: lineItemsDraft.map((li) => ({
          description: li.description.trim() || null,
          quantity: li.quantity.trim() === "" ? null : li.quantity.trim(),
          unitPrice: li.unitPrice.trim() === "" ? null : li.unitPrice.trim(),
          amount: li.amount.trim() === "" ? null : li.amount.trim(),
        })),
      };
      const res = await fetch(`/api/v1/documents/${selected.id}/result`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error?.message ?? "Save failed");
      } else {
        showToast(`Saved revision #${data.revision} (${data.status.replace("_", " ")})`);
        await openDocument(selected.id, true);
        await refreshList();
      }
    } catch {
      showToast("Network error while saving corrections");
    } finally {
      setSaving(false);
    }
  };

  const submitFindingDisposition = async (
    findingId: string,
    action: "resolve" | "dismiss"
  ) => {
    if (!selected) return;
    if (!findingReason.trim()) {
      showToast("Enter a brief reason before resolving or dismissing");
      return;
    }
    try {
      const res = await fetch(
        `/api/v1/documents/${selected.id}/findings/${findingId}/resolve`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, reason: findingReason.trim() }),
        }
      );
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error?.message ?? "Could not update finding");
        return;
      }
      setActiveFindingId(null);
      setFindingReason("");
      showToast(action === "dismiss" ? "Finding dismissed" : "Finding resolved");
      await openDocument(selected.id, true);
      await refreshList();
    } catch {
      showToast("Network error while updating finding");
    }
  };

  const retryDocument = async () => {
    if (!selected || reprocessing) return;
    setReprocessing(true);
    try {
      const res = await fetch(`/api/v1/documents/${selected.id}/reprocess`, {
        method: "POST",
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message ?? "Could not reprocess document");
      showToast("Document queued for reprocessing");
      await openDocument(selected.id, false);
      await refreshList();
    } catch (error) {
      showToast(error instanceof Error ? error.message : "Could not reprocess document");
    } finally {
      setReprocessing(false);
    }
  };

  const resetFilters = () => {
    setQuery("");
    setDebouncedQuery("");
    setStatusFilter("");
    setSeverityFilter("");
    setSupplierFilter("");
    setInvoiceFilter("");
    setDateFrom("");
    setDateTo("");
    setOffset(0);
    setSearchMode("filter");
  };

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">L</div>
          LedgerLens
        </div>
        <div className="top-right">
          <span>AI Document Intelligence & Cross-Verification</span>
          <div className="avatar">LL</div>
        </div>
      </header>

      <main className="main">
        <div className="heading-row">
          <div>
            <div className="eyebrow">Operations / Document Workspace</div>
            <h1>Document intelligence</h1>
            <p className="lead">
              Ingest ~1,000-page PDFs, scanned images, Excel & CSV ledgers with AI extraction,
              PDF–Excel / PDF–PDF cross-verification, and semantic search.
            </p>
          </div>
        </div>

        {apiErrorBanner && <div className="error-banner">{apiErrorBanner}</div>}

        <section className="stats">
          <div className="stat">
            <div className="stat-label">Matching documents</div>
            <div className="stat-value">{stats.total}</div>
            <div className="stat-note">Across active filters</div>
          </div>
          <div className="stat">
            <div className="stat-label">In progress</div>
            <div className="stat-value">{stats.processing}</div>
            <div className="stat-note">Queued or processing</div>
          </div>
          <div className="stat">
            <div className="stat-label">Needs review</div>
            <div className="stat-value">{stats.review}</div>
            <div className="stat-note">Open validation or cross-check findings</div>
          </div>
          <div className="stat">
            <div className="stat-label">Completed</div>
            <div className="stat-value">{stats.completed}</div>
            <div className="stat-note">Verified with no open findings</div>
          </div>
        </section>

        <section
          className={`panel upload ${dragging ? "dragging" : ""}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={handleDrop}
        >
          <div>
            <h2>Upload business documents</h2>
            <p>
              Drag & drop or choose PDF (digital or scanned), JPG, PNG, TIFF, XLSX, XLS, or CSV
              (up to 20 files / 100 MB per batch)
            </p>
          </div>
          <div className="upload-actions">
            <label className="button">
              {uploading ? "Uploading batch..." : "Choose files"}
              <input
                type="file"
                multiple
                accept=".pdf,.jpg,.jpeg,.png,.tif,.tiff,.xls,.xlsx,.csv"
                onChange={handleFileInput}
                hidden
                disabled={uploading}
              />
            </label>
          </div>
        </section>

        <section className="panel">
          <div className="toolbar">
            <div>
              <h2>Documents & Semantic Search</h2>
              <div className="subtext">
                Filter records or run hybrid keyword + semantic vector search across pages
              </div>
            </div>
            <div className="search-bar">
              <input
                className="search"
                aria-label="Search documents"
                placeholder={
                  searchMode === "semantic"
                    ? "Describe concept (e.g. cloud server hosting charges)..."
                    : "Search filename, invoice #, supplier, or text..."
                }
                value={query}
                onChange={(e) => {
                  setOffset(0);
                  setQuery(e.target.value);
                }}
              />
              <select
                className="input"
                aria-label="Search mode"
                value={searchMode}
                onChange={(e) =>
                  setSearchMode(
                    e.target.value as "filter" | "hybrid" | "semantic" | "keyword"
                  )
                }
              >
                <option value="filter">Table filter</option>
                <option value="hybrid">Hybrid search (FTS + Semantic)</option>
                <option value="semantic">Semantic vector search</option>
                <option value="keyword">Keyword snippet search</option>
              </select>
              <button className="button secondary sm" type="button" onClick={resetFilters}>
                Reset
              </button>
            </div>
          </div>

          <div className="filter-grid">
            <select
              className="input"
              aria-label="Filter by status"
              value={statusFilter}
              onChange={(e) => {
                setOffset(0);
                setStatusFilter(e.target.value);
              }}
            >
              <option value="">All statuses</option>
              {["queued", "processing", "needs_review", "completed", "failed", "cancelled"].map(
                (s) => (
                  <option key={s} value={s}>
                    {s.replace("_", " ")}
                  </option>
                )
              )}
            </select>
            <select
              className="input"
              aria-label="Filter by finding severity"
              value={severityFilter}
              onChange={(e) => {
                setOffset(0);
                setSeverityFilter(e.target.value);
              }}
            >
              <option value="">Any finding severity</option>
              <option value="error">Errors only</option>
              <option value="warning">Warnings only</option>
            </select>
            <input
              className="input"
              aria-label="Filter by supplier"
              placeholder="Supplier name..."
              value={supplierFilter}
              onChange={(e) => {
                setOffset(0);
                setSupplierFilter(e.target.value);
              }}
            />
            <input
              className="input"
              aria-label="Filter by invoice number"
              placeholder="Invoice #..."
              value={invoiceFilter}
              onChange={(e) => {
                setOffset(0);
                setInvoiceFilter(e.target.value);
              }}
            />
            <input
              className="input"
              type="date"
              aria-label="Invoice date from"
              title="Invoice date from"
              value={dateFrom}
              onChange={(e) => {
                setOffset(0);
                setDateFrom(e.target.value);
              }}
            />
            <input
              className="input"
              type="date"
              aria-label="Invoice date to"
              title="Invoice date to"
              value={dateTo}
              onChange={(e) => {
                setOffset(0);
                setDateTo(e.target.value);
              }}
            />
          </div>

          {searchMode !== "filter" && debouncedQuery && (
            <div className="search-hits">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <strong>
                  {searching
                    ? "Searching..."
                    : `${searchHits.length} ${searchMode} search result${
                        searchHits.length === 1 ? "" : "s"
                      } for "${debouncedQuery}"`}
                </strong>
                <span className="subtext">Click Inspect to open full review drawer</span>
              </div>
              {searchHits.map((hit) => (
                <div className="search-hit" key={`${hit.id}-${hit.page_number}`}>
                  <div>
                    <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                      <strong>{hit.original_filename}</strong>
                      <span className={`badge ${hit.match_type}`}>{hit.match_type}</span>
                      <span className={`badge ${hit.status}`}>{hit.status.replace("_", " ")}</span>
                      <span className="subtext">
                        Score: {(hit.score * 100).toFixed(0)}%
                        {hit.page_number ? ` · Page/Chunk ${hit.page_number}` : ""}
                        {hit.invoice_number ? ` · #${hit.invoice_number}` : ""}
                        {hit.total_amount ? ` · ${money(hit.total_amount, hit.currency)}` : ""}
                      </span>
                    </div>
                    <div className="subtext" style={{ marginTop: 6, color: "#2d3b33" }}>
                      {hit.snippet}
                    </div>
                  </div>
                  <button
                    className="button secondary sm"
                    type="button"
                    onClick={() => void openDocument(hit.id)}
                  >
                    Inspect
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Document</th>
                  <th>Status & Progress</th>
                  <th>Supplier</th>
                  <th>Invoice #</th>
                  <th>Invoice Date</th>
                  <th>Total</th>
                  <th>Findings</th>
                </tr>
              </thead>
              <tbody>
                {documents.map((doc) => {
                  const pct =
                    doc.progress_total && doc.progress_total > 0
                      ? Math.min(100, Math.round((doc.progress_done / doc.progress_total) * 100))
                      : null;
                  return (
                    <React.Fragment key={doc.id}>
                      <tr
                        className="doc-row"
                        tabIndex={0}
                        aria-expanded={selected?.id === doc.id}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            if (selected?.id === doc.id) setSelected(null);
                            else void openDocument(doc.id);
                          }
                        }}
                        onClick={() =>
                          selected?.id === doc.id ? setSelected(null) : void openDocument(doc.id)
                        }
                      >
                        <td>
                          <div className="filename">{doc.original_filename}</div>
                          <div className="subtext">
                            {new Date(doc.uploaded_at).toLocaleString()} ·{" "}
                            {(Number(doc.size_bytes) / 1024 / 1024).toFixed(2)} MB
                            {doc.page_count ? ` · ${doc.page_count} pg/sh` : ""}
                          </div>
                        </td>
                        <td>
                          <span className={`badge ${doc.status}`}>
                            {doc.status.replace("_", " ")}
                          </span>
                          {["queued", "processing"].includes(doc.status) && (
                            <div>
                              <div className="subtext">
                                {doc.progress_total
                                  ? `${doc.progress_done} / ${doc.progress_total} pages (${pct}%)`
                                  : doc.progress_done > 0
                                  ? `${doc.progress_done} pages read`
                                  : "Waiting for worker..."}
                              </div>
                              {pct !== null && (
                                <div className="progress-track">
                                  <div className="progress-fill" style={{ width: `${pct}%` }} />
                                </div>
                              )}
                            </div>
                          )}
                          {doc.status === "failed" && doc.failure_code && (
                            <div className="subtext" style={{ color: "var(--red)" }}>
                              {doc.failure_code}
                            </div>
                          )}
                        </td>
                        <td>{doc.supplier_name ?? "—"}</td>
                        <td>{doc.invoice_number ?? "—"}</td>
                        <td>{doc.invoice_date ? String(doc.invoice_date).slice(0, 10) : "—"}</td>
                        <td>{money(doc.total_amount, doc.currency)}</td>
                        <td>{doc.finding_count || "—"}</td>
                      </tr>

                      {selected?.id === doc.id && (
                        <tr>
                          <td colSpan={7}>
                            <div className="review">
                              <div className="review-grid">
                                {/* Left column: Header fields, line items, cross-verification & findings */}
                                <div>
                                  <div
                                    style={{
                                      display: "flex",
                                      justifyContent: "space-between",
                                      alignItems: "center",
                                      flexWrap: "wrap",
                                      gap: 8,
                                      marginBottom: 14,
                                    }}
                                  >
                                    <div>
                                      <h2>Extracted invoice data</h2>
                                      {selected.revision && (
                                        <div className="subtext">
                                          Revision #{selected.revision} · Provider:{" "}
                                          {selected.provider ?? "mock"}
                                          {selected.overall_confidence
                                            ? ` · Confidence ${(
                                                Number(selected.overall_confidence) * 100
                                              ).toFixed(0)}%`
                                            : ""}
                                        </div>
                                      )}
                                    </div>
                                    <div style={{ display: "flex", gap: 8 }}>
                                      <a
                                        className="button secondary sm"
                                        href={`/api/v1/documents/${selected.id}/file`}
                                        target="_blank"
                                        rel="noreferrer"
                                      >
                                        View source
                                      </a>
                                      <button
                                        className="button secondary sm"
                                        type="button"
                                        disabled={
                                          reprocessing ||
                                          ["queued", "processing"].includes(selected.status)
                                        }
                                        onClick={() => void retryDocument()}
                                      >
                                        {reprocessing ? "Queueing..." : "Reprocess"}
                                      </button>
                                    </div>
                                  </div>

                                  {selected.result_id ? (
                                    <form
                                      key={`${selected.id}-${selected.result_id}`}
                                      onSubmit={saveCorrections}
                                    >
                                      <div className="fields">
                                        {(
                                          [
                                            ["invoice_number", "Invoice number", selected.invoice_number, "text"],
                                            ["invoice_date", "Invoice date (YYYY-MM-DD)", selected.invoice_date, "date"],
                                            ["supplier_name", "Supplier", selected.supplier_name, "text"],
                                            ["customer_name", "Customer", selected.customer_name, "text"],
                                            ["subtotal", "Subtotal", selected.subtotal, "text"],
                                            ["tax_amount", "Tax amount", selected.tax_amount, "text"],
                                            ["total_amount", "Total amount", selected.total_amount, "text"],
                                            ["currency", "Currency (ISO 3-letter)", selected.currency?.trim() ?? null, "text"],
                                          ] as const
                                        ).map(([name, label, value, inputType]) => (
                                          <div className="field" key={name}>
                                            <label>{label}</label>
                                            <input
                                              name={name}
                                              type={inputType}
                                              defaultValue={
                                                name === "invoice_date" && value
                                                  ? String(value).slice(0, 10)
                                                  : value ?? ""
                                              }
                                            />
                                          </div>
                                        ))}
                                      </div>

                                      {/* Line Items Editor */}
                                      <div className="line-items-box">
                                        <div
                                          style={{
                                            display: "flex",
                                            justifyContent: "space-between",
                                            alignItems: "center",
                                          }}
                                        >
                                          <h3>Line items ({lineItemsDraft.length})</h3>
                                          <button
                                            className="button secondary sm"
                                            type="button"
                                            onClick={() =>
                                              setLineItemsDraft((curr) => [
                                                ...curr,
                                                {
                                                  description: "",
                                                  quantity: "1",
                                                  unitPrice: "",
                                                  amount: "",
                                                },
                                              ])
                                            }
                                          >
                                            + Add line
                                          </button>
                                        </div>
                                        {lineItemsDraft.length > 0 ? (
                                          <>
                                            <div
                                              className="line-item-row subtext"
                                              style={{ fontWeight: 700 }}
                                            >
                                              <span>Description</span>
                                              <span>Qty</span>
                                              <span>Unit price</span>
                                              <span>Amount</span>
                                              <span />
                                            </div>
                                            {lineItemsDraft.map((item, idx) => (
                                              <div className="line-item-row" key={idx}>
                                                <input
                                                  placeholder="Description"
                                                  value={item.description}
                                                  onChange={(e) =>
                                                    setLineItemsDraft((curr) =>
                                                      curr.map((r, i) =>
                                                        i === idx
                                                          ? { ...r, description: e.target.value }
                                                          : r
                                                      )
                                                    )
                                                  }
                                                />
                                                <input
                                                  placeholder="Qty"
                                                  value={item.quantity}
                                                  onChange={(e) =>
                                                    setLineItemsDraft((curr) =>
                                                      curr.map((r, i) =>
                                                        i === idx
                                                          ? { ...r, quantity: e.target.value }
                                                          : r
                                                      )
                                                    )
                                                  }
                                                />
                                                <input
                                                  placeholder="Unit price"
                                                  value={item.unitPrice}
                                                  onChange={(e) =>
                                                    setLineItemsDraft((curr) =>
                                                      curr.map((r, i) =>
                                                        i === idx
                                                          ? { ...r, unitPrice: e.target.value }
                                                          : r
                                                      )
                                                    )
                                                  }
                                                />
                                                <input
                                                  placeholder="Amount"
                                                  value={item.amount}
                                                  onChange={(e) =>
                                                    setLineItemsDraft((curr) =>
                                                      curr.map((r, i) =>
                                                        i === idx
                                                          ? { ...r, amount: e.target.value }
                                                          : r
                                                      )
                                                    )
                                                  }
                                                />
                                                <button
                                                  className="button danger sm"
                                                  type="button"
                                                  aria-label="Remove line item"
                                                  onClick={() =>
                                                    setLineItemsDraft((curr) =>
                                                      curr.filter((_, i) => i !== idx)
                                                    )
                                                  }
                                                >
                                                  ×
                                                </button>
                                              </div>
                                            ))}
                                          </>
                                        ) : (
                                          <div className="subtext" style={{ marginTop: 6 }}>
                                            No line items extracted for this document.
                                          </div>
                                        )}
                                      </div>

                                      <div className="field" style={{ marginTop: 12 }}>
                                        <label>Correction reason (audit trail)</label>
                                        <input
                                          name="correction_reason"
                                          maxLength={1000}
                                          placeholder="Why are these values being updated?"
                                        />
                                      </div>

                                      <button
                                        className="button"
                                        style={{ marginTop: 12 }}
                                        type="submit"
                                        disabled={saving}
                                      >
                                        {saving ? "Saving revision..." : "Save corrections"}
                                      </button>
                                    </form>
                                  ) : (
                                    <div className="empty">
                                      {selected.failure_message
                                        ? `${selected.failure_code ?? "FAILED"}: ${selected.failure_message}`
                                        : "Extraction is queued or currently processing."}
                                    </div>
                                  )}

                                  {/* Cross-Verification Panel (PDF <-> PDF & PDF <-> Excel/CSV) */}
                                  <div style={{ marginTop: 20 }}>
                                    <h2>Cross-document verification (PDF–PDF / PDF–Excel)</h2>
                                    {selected.cross_verifications &&
                                    selected.cross_verifications.length > 0 ? (
                                      selected.cross_verifications.map((cv) => (
                                        <div className="cross-card" key={cv.id}>
                                          <div
                                            style={{
                                              display: "flex",
                                              justifyContent: "space-between",
                                              alignItems: "center",
                                              gap: 8,
                                            }}
                                          >
                                            <div>
                                              <span className={`badge ${cv.status}`}>
                                                {cv.comparisonKind.replace("_", "–").toUpperCase()}:{" "}
                                                {cv.status}
                                              </span>{" "}
                                              <strong>
                                                {cv.counterpartFilename ?? cv.targetDocumentId}
                                              </strong>{" "}
                                              <span className="subtext">
                                                (Invoice #{cv.invoiceNumber})
                                              </span>
                                            </div>
                                            <button
                                              className="button secondary sm"
                                              type="button"
                                              onClick={() =>
                                                void openDocument(cv.targetDocumentId)
                                              }
                                            >
                                              Open counterpart
                                            </button>
                                          </div>
                                          {cv.discrepancies?.length > 0 && (
                                            <ul style={{ margin: "6px 0 0 18px", padding: 0 }}>
                                              {cv.discrepancies.map((d, i) => (
                                                <li key={i} style={{ color: "var(--red)" }}>
                                                  {d.message}
                                                </li>
                                              ))}
                                            </ul>
                                          )}
                                        </div>
                                      ))
                                    ) : (
                                      <p className="subtext">
                                        No matching counterpart PDF or Excel/CSV ledger entry found
                                        yet for this invoice number.
                                      </p>
                                    )}
                                  </div>

                                  {/* Validation Findings Panel */}
                                  <div style={{ marginTop: 20 }}>
                                    <h2>Validation findings ({selected.findings.length})</h2>
                                    {selected.findings.length ? (
                                      selected.findings.map((f) => (
                                        <div
                                          className={`finding ${f.severity}`}
                                          key={f.id}
                                        >
                                          <div
                                            style={{
                                              display: "flex",
                                              justifyContent: "space-between",
                                              alignItems: "flex-start",
                                              gap: 10,
                                            }}
                                          >
                                            <div>
                                              <span className={`badge ${f.severity}`}>
                                                {f.severity}
                                              </span>{" "}
                                              <strong>{f.fieldPath ?? f.code}</strong> — {f.message}
                                            </div>
                                            {activeFindingId !== f.id && (
                                              <button
                                                className="button secondary sm"
                                                type="button"
                                                onClick={() => {
                                                  setActiveFindingId(f.id);
                                                  setFindingReason("");
                                                }}
                                              >
                                                Review
                                              </button>
                                            )}
                                          </div>
                                          {activeFindingId === f.id && (
                                            <div
                                              style={{
                                                display: "flex",
                                                gap: 6,
                                                marginTop: 8,
                                                flexWrap: "wrap",
                                              }}
                                            >
                                              <input
                                                className="input"
                                                style={{ flex: 1, minWidth: 180, height: 32 }}
                                                placeholder="Audit reason..."
                                                value={findingReason}
                                                onChange={(e) => setFindingReason(e.target.value)}
                                              />
                                              <button
                                                className="button sm"
                                                type="button"
                                                onClick={() =>
                                                  void submitFindingDisposition(f.id, "resolve")
                                                }
                                              >
                                                Resolve
                                              </button>
                                              <button
                                                className="button secondary sm"
                                                type="button"
                                                onClick={() =>
                                                  void submitFindingDisposition(f.id, "dismiss")
                                                }
                                              >
                                                Dismiss
                                              </button>
                                              <button
                                                className="button secondary sm"
                                                type="button"
                                                onClick={() => setActiveFindingId(null)}
                                              >
                                                Cancel
                                              </button>
                                            </div>
                                          )}
                                        </div>
                                      ))
                                    ) : (
                                      <p className="subtext">No open validation findings.</p>
                                    )}
                                  </div>
                                </div>

                                {/* Right column: Extracted Page Text & Processing Attempts History */}
                                <div>
                                  <div className="tabs">
                                    <button
                                      className={`button sm ${
                                        rightTab === "text" ? "" : "secondary"
                                      }`}
                                      type="button"
                                      onClick={() => setRightTab("text")}
                                    >
                                      Extracted text ({pageTotal})
                                    </button>
                                    <button
                                      className={`button sm ${
                                        rightTab === "attempts" ? "" : "secondary"
                                      }`}
                                      type="button"
                                      onClick={() => {
                                        setRightTab("attempts");
                                        void loadAttempts(selected.id);
                                      }}
                                    >
                                      Processing history ({attempts.length})
                                    </button>
                                  </div>

                                  {rightTab === "text" ? (
                                    <>
                                      {selected.pages.length ? (
                                        selected.pages.map((p) => (
                                          <div key={p.number}>
                                            <div
                                              className="subtext"
                                              style={{ margin: "8px 0 4px" }}
                                            >
                                              Page/Sheet {p.number} · {p.source}
                                              {p.confidence != null
                                                ? ` · OCR ${(Number(p.confidence) * 100).toFixed(
                                                    1
                                                  )}%`
                                                : ""}
                                            </div>
                                            <div className="page-text">
                                              {p.text || "No readable text extracted on this page."}
                                            </div>
                                          </div>
                                        ))
                                      ) : (
                                        <div className="empty">
                                          Text preview will appear once pages are processed.
                                        </div>
                                      )}
                                      <div className="toolbar" style={{ marginTop: 10 }}>
                                        <button
                                          className="button secondary sm"
                                          type="button"
                                          disabled={pageOffset === 0}
                                          onClick={() =>
                                            void loadPages(
                                              selected.id,
                                              Math.max(0, pageOffset - 10)
                                            ).then((pages) =>
                                              setSelected((curr) =>
                                                curr ? { ...curr, pages } : curr
                                              )
                                            )
                                          }
                                        >
                                          Previous pages
                                        </button>
                                        <span className="subtext">
                                          {pageTotal ? pageOffset + 1 : 0}–
                                          {Math.min(pageOffset + 10, pageTotal)} of {pageTotal}{" "}
                                          pages
                                        </span>
                                        <button
                                          className="button secondary sm"
                                          type="button"
                                          disabled={pageOffset + 10 >= pageTotal}
                                          onClick={() =>
                                            void loadPages(selected.id, pageOffset + 10).then(
                                              (pages) =>
                                                setSelected((curr) =>
                                                  curr ? { ...curr, pages } : curr
                                                )
                                            )
                                          }
                                        >
                                          Next pages
                                        </button>
                                      </div>
                                    </>
                                  ) : (
                                    <div>
                                      {attempts.length ? (
                                        attempts.map((a) => (
                                          <div className="cross-card" key={a.id}>
                                            <div
                                              style={{
                                                display: "flex",
                                                justifyContent: "space-between",
                                              }}
                                            >
                                              <strong>
                                                Attempt #{a.attempt_number} ({a.stage})
                                              </strong>
                                              <span className={`badge ${a.status}`}>
                                                {a.status}
                                              </span>
                                            </div>
                                            <div className="subtext">
                                              Pages: {a.pages_processed}
                                              {a.duration_ms != null
                                                ? ` · Duration: ${a.duration_ms} ms`
                                                : ""}
                                              {a.started_at
                                                ? ` · Started: ${new Date(
                                                    a.started_at
                                                  ).toLocaleTimeString()}`
                                                : ""}
                                            </div>
                                            {a.error_message && (
                                              <div
                                                className="subtext"
                                                style={{ color: "var(--red)", marginTop: 4 }}
                                              >
                                                {a.error_code ?? "ERROR"}: {a.error_message}
                                              </div>
                                            )}
                                          </div>
                                        ))
                                      ) : (
                                        <div className="empty">No processing attempts recorded.</div>
                                      )}
                                    </div>
                                  )}
                                </div>
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
                {!documents.length && (
                  <tr>
                    <td colSpan={7} className="empty">
                      No matching documents found. Upload files above or adjust your filters.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <div className="toolbar" style={{ justifyContent: "flex-end" }}>
            <button
              className="button secondary sm"
              type="button"
              disabled={offset === 0}
              onClick={() => setOffset(Math.max(0, offset - 25))}
            >
              Previous
            </button>
            <span className="subtext">
              {total ? offset + 1 : 0}–{Math.min(total, offset + 25)} of {total}
            </span>
            <button
              className="button secondary sm"
              type="button"
              disabled={offset + 25 >= total}
              onClick={() => setOffset(offset + 25)}
            >
              Next
            </button>
          </div>
        </section>
      </main>

      <footer className="footer">
        LedgerLens · Document Intelligence Workspace · Verify financial calculations before ledger
        posting
      </footer>
      {toast && (
        <div className="toast" role="status">
          {toast}
        </div>
      )}
    </div>
  );
}

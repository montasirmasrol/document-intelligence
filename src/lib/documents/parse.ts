import { parse as parseCsv } from "csv-parse/sync";
import * as XLSX from "xlsx";
import {
  createDocumentError,
  type ParseOptions,
  type ParsedSegment,
} from "./types";

function normalizeOptions(
  optionsOrSkip?: Set<number> | ParseOptions
): Required<Pick<ParseOptions, "skipPages">> & Pick<ParseOptions, "onProgressTotal"> {
  if (optionsOrSkip instanceof Set) {
    return { skipPages: optionsOrSkip };
  }
  return {
    skipPages: optionsOrSkip?.skipPages ?? new Set<number>(),
    onProgressTotal: optionsOrSkip?.onProgressTotal,
  };
}

/**
 * Reconstructs readable multi-line text from PDF.js TextContent items,
 * honoring both explicit `hasEOL` markers and vertical baseline shifts (`transform[5]`).
 */
export function extractPdfPageText(items: unknown[]): string {
  const parts: string[] = [];
  let prevY: number | null = null;

  for (const raw of items) {
    if (typeof raw !== "object" || raw === null || !("str" in raw)) continue;
    const item = raw as { str: unknown; hasEOL?: boolean; transform?: unknown };
    const str = String(item.str ?? "");
    const y =
      Array.isArray(item.transform) && typeof item.transform[5] === "number"
        ? item.transform[5]
        : null;

    if (prevY !== null && y !== null && Math.abs(y - prevY) > 2.5) {
      if (parts.length && !parts[parts.length - 1].endsWith("\n")) {
        parts.push("\n");
      }
    }

    if (str) {
      const last = parts[parts.length - 1];
      if (last && !last.endsWith("\n") && !last.endsWith(" ") && !str.startsWith(" ")) {
        parts.push(" ");
      }
      parts.push(str);
    }

    if (item.hasEOL) {
      parts.push("\n");
    }
    if (y !== null && str.trim().length > 0) {
      prevY = y;
    }
  }

  return parts
    .join("")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Inspects `.xlsx` ZIP Central Directory headers prior to full decompression
 * to block archive bombs, excessive file counts, and non-workbook ZIPs.
 */
export function inspectXlsxZipSafety(data: Buffer): void {
  const maxUncompressed = Number(
    process.env.MAX_ARCHIVE_UNCOMPRESSED_BYTES ?? 157_286_400 // 150 MiB
  );
  const maxEntries = 5_000;
  const maxRatio = 200;

  if (data.length < 22 || data.readUInt32LE(0) !== 0x04034b50) {
    throw createDocumentError("Workbook archive header is invalid or corrupted", "CORRUPT_DOCUMENT");
  }

  // Locate End of Central Directory (EOCD: 0x06054b50) within last 65,557 bytes
  const minEocdOffset = Math.max(0, data.length - 65_557);
  let eocdOffset = -1;
  for (let i = data.length - 22; i >= minEocdOffset; i--) {
    if (data.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw createDocumentError("Workbook ZIP directory is truncated or corrupted", "CORRUPT_DOCUMENT");
  }

  const totalEntries = data.readUInt16LE(eocdOffset + 10);
  const cdSize = data.readUInt32LE(eocdOffset + 12);
  const cdOffset = data.readUInt32LE(eocdOffset + 16);

  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw createDocumentError("ZIP64 oversized workbook archives are rejected", "ARCHIVE_BOMB_DETECTED");
  }
  if (totalEntries > maxEntries) {
    throw createDocumentError(
      `Workbook archive contains too many entries (${totalEntries} > ${maxEntries})`,
      "ARCHIVE_BOMB_DETECTED"
    );
  }
  if (cdOffset + cdSize > data.length) {
    throw createDocumentError("Workbook central directory exceeds file bounds", "CORRUPT_DOCUMENT");
  }

  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;
  let totalUncompressed = 0;
  let totalCompressed = 0;
  let hasWorkbookXml = false;

  for (let entry = 0; entry < totalEntries && cursor + 46 <= cdEnd; entry++) {
    if (data.readUInt32LE(cursor) !== 0x02014b50) {
      throw createDocumentError("Corrupt central directory entry in workbook", "CORRUPT_DOCUMENT");
    }
    const flags = data.readUInt16LE(cursor + 8);
    if ((flags & 0x0001) !== 0) {
      throw createDocumentError("Encrypted workbook archives are not supported", "ENCRYPTED_DOCUMENT");
    }
    const compressed = data.readUInt32LE(cursor + 20);
    const uncompressed = data.readUInt32LE(cursor + 24);
    const nameLen = data.readUInt16LE(cursor + 28);
    const extraLen = data.readUInt16LE(cursor + 30);
    const commentLen = data.readUInt16LE(cursor + 32);

    if (compressed === 0xffffffff || uncompressed === 0xffffffff) {
      throw createDocumentError("ZIP64 entry size exceeds safe bounds", "ARCHIVE_BOMB_DETECTED");
    }

    totalCompressed += compressed;
    totalUncompressed += uncompressed;
    if (totalUncompressed > maxUncompressed) {
      throw createDocumentError(
        `Workbook uncompressed size exceeds ${maxUncompressed} bytes`,
        "ARCHIVE_BOMB_DETECTED"
      );
    }

    const entryName = data.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    if (entryName === "xl/workbook.xml" || entryName === "xl/workbook.bin") {
      hasWorkbookXml = true;
    }

    cursor += 46 + nameLen + extraLen + commentLen;
  }

  if (
    totalUncompressed > 10 * 1024 * 1024 &&
    totalCompressed > 0 &&
    totalUncompressed / totalCompressed > maxRatio
  ) {
    throw createDocumentError(
      "Workbook archive compression ratio exceeds safe decompression threshold",
      "ARCHIVE_BOMB_DETECTED"
    );
  }

  if (!hasWorkbookXml) {
    throw createDocumentError(
      "ZIP archive is not a valid OpenXML (.xlsx) workbook",
      "CORRUPT_DOCUMENT"
    );
  }
}

export async function* parseDocument(
  type: string,
  data: Buffer,
  optionsOrSkip?: Set<number> | ParseOptions
): AsyncGenerator<ParsedSegment> {
  const { skipPages, onProgressTotal } = normalizeOptions(optionsOrSkip);

  if (!data.length) {
    throw createDocumentError("Uploaded file is empty (0 bytes)", "EMPTY_DOCUMENT");
  }

  if (type === "pdf") {
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const { createCanvas } = await import("@napi-rs/canvas");
    const task = pdfjs.getDocument({ data: new Uint8Array(data), useSystemFonts: true });
    let pdf: Awaited<typeof task.promise>;
    try {
      pdf = await task.promise;
    } catch (error) {
      await task.destroy().catch(() => undefined);
      const errName = (error as { name?: string })?.name ?? "";
      const errMsg = error instanceof Error ? error.message : String(error);
      if (errName === "PasswordException" || /password|encrypt/i.test(errMsg)) {
        throw createDocumentError(
          "Encrypted or password-protected PDF documents are not supported",
          "ENCRYPTED_DOCUMENT"
        );
      }
      throw createDocumentError(
        `Corrupted or unreadable PDF document: ${errMsg.slice(0, 200)}`,
        "CORRUPT_DOCUMENT"
      );
    }

    const maxPages = Number(process.env.MAX_DOCUMENT_PAGES ?? 2_000);
    if (pdf.numPages > maxPages) {
      await task.destroy();
      throw createDocumentError(
        `PDF exceeds the ${maxPages} page limit (${pdf.numPages} pages)`,
        "PAGE_LIMIT_EXCEEDED"
      );
    }
    if (pdf.numPages < 1) {
      await task.destroy();
      throw createDocumentError("PDF contains zero pages", "EMPTY_DOCUMENT");
    }

    await onProgressTotal?.(pdf.numPages);

    const { createWorker } = await import("tesseract.js");
    let ocrWorker: Awaited<ReturnType<typeof createWorker>> | undefined;
    try {
      for (let n = 1; n <= pdf.numPages; n++) {
        if (skipPages.has(n)) continue;
        const page = await pdf.getPage(n);
        try {
          const content = await page.getTextContent();
          let text = extractPdfPageText(content.items);
          let source = "native_pdf";
          let confidence: number | undefined;
          if (text.replace(/\s/g, "").length < 12) {
            ocrWorker ??= await createWorker(process.env.OCR_LANG ?? "eng", undefined, {
              langPath: process.env.OCR_LANG_PATH,
              cachePath: process.env.OCR_CACHE_PATH,
            });
            const initial = page.getViewport({ scale: 1 });
            const scale = Math.min(
              2.0,
              3000 / Math.max(1, initial.width, initial.height),
              Math.sqrt(12_000_000 / Math.max(1, initial.width * initial.height))
            );
            const viewport = page.getViewport({ scale });
            const canvas = createCanvas(
              Math.max(1, Math.ceil(viewport.width)),
              Math.max(1, Math.ceil(viewport.height))
            );
            const context = canvas.getContext("2d");
            await page.render({
              canvas: canvas as never,
              canvasContext: context as never,
              viewport,
            }).promise;
            const rawPng = canvas.toBuffer("image/png");
            const sharpModule = await import("sharp");
            const preprocessed = await sharpModule
              .default(rawPng, { limitInputPixels: 40_000_000 })
              .grayscale()
              .normalize()
              .png()
              .toBuffer();
            const result = await ocrWorker.recognize(preprocessed);
            text = result.data.text.trim();
            confidence = result.data.confidence;
            source = "ocr";
          }
          yield {
            number: n,
            text,
            source,
            metadata: confidence === undefined ? { pageCount: pdf.numPages } : { confidence, pageCount: pdf.numPages },
          };
        } finally {
          page.cleanup();
        }
      }
    } finally {
      if (ocrWorker) await ocrWorker.terminate();
      await task.destroy();
    }
    return;
  }

  if (type === "xlsx" || type === "xls") {
    if (type === "xlsx") {
      inspectXlsxZipSafety(data);
    }
    let book: XLSX.WorkBook;
    try {
      book = XLSX.read(data, { type: "buffer", cellDates: true, cellFormula: false });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/password|encrypt/i.test(msg)) {
        throw createDocumentError("Encrypted spreadsheets are not supported", "ENCRYPTED_DOCUMENT");
      }
      throw createDocumentError(`Corrupted or unreadable spreadsheet: ${msg.slice(0, 200)}`, "CORRUPT_DOCUMENT");
    }

    if (!book.SheetNames.length) {
      throw createDocumentError("Spreadsheet contains no sheets", "EMPTY_DOCUMENT");
    }
    if (book.SheetNames.length > 200) {
      throw createDocumentError("Spreadsheet exceeds the 200 sheet limit", "SHEET_LIMIT_EXCEEDED");
    }

    await onProgressTotal?.(book.SheetNames.length);
    const maxRows = Number(process.env.MAX_SHEET_ROWS ?? 100_000);
    let totalNonEmptyRows = 0;

    for (const [index, name] of book.SheetNames.entries()) {
      const sheet = book.Sheets[name];
      const rows = sheet
        ? XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: false, defval: "" })
        : [];
      if (rows.length > maxRows) {
        throw createDocumentError(`Sheet "${name}" exceeds the ${maxRows} row limit`, "ROW_LIMIT_EXCEEDED");
      }
      const nonEmptyRows = rows.filter((row) =>
        row.some((cell) => String(cell ?? "").trim().length > 0)
      );
      totalNonEmptyRows += nonEmptyRows.length;
      if (skipPages.has(index + 1)) continue;
      yield {
        number: index + 1,
        text: nonEmptyRows
          .map((row) => row.map((v) => String(v ?? "").trim()).join(" | "))
          .join("\n"),
        source: "spreadsheet",
        metadata: { sheet: name, rowCount: nonEmptyRows.length },
      };
    }

    if (totalNonEmptyRows === 0 && skipPages.size === 0) {
      throw createDocumentError("Spreadsheet contains no data rows", "EMPTY_DOCUMENT");
    }
    return;
  }

  if (type === "csv") {
    const maxRows = Number(process.env.MAX_SHEET_ROWS ?? 100_000);
    let rows: unknown[][];
    try {
      rows = parseCsv(data.toString("utf8"), {
        bom: true,
        skip_empty_lines: true,
        relax_column_count: true,
        to: maxRows + 1,
      }) as unknown[][];
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw createDocumentError(`Malformed CSV file: ${msg.slice(0, 200)}`, "CORRUPT_DOCUMENT");
    }

    const nonEmptyRows = rows.filter((row) =>
      row.some((cell) => String(cell ?? "").trim().length > 0)
    );
    if (!nonEmptyRows.length) {
      throw createDocumentError("CSV document contains no rows", "EMPTY_DOCUMENT");
    }
    if (rows.length > maxRows) {
      throw createDocumentError(`CSV exceeds the ${maxRows} row limit`, "ROW_LIMIT_EXCEEDED");
    }

    await onProgressTotal?.(1);
    if (skipPages.has(1)) return;

    const text = nonEmptyRows
      .map((row) => row.map((cell) => String(cell ?? "").trim()).join(" | "))
      .join("\n");
    yield {
      number: 1,
      text,
      source: "spreadsheet",
      metadata: { rowCount: nonEmptyRows.length },
    };
    return;
  }

  if (["jpg", "png", "tiff"].includes(type)) {
    const sharpModule = await import("sharp");
    let metadata: Awaited<ReturnType<ReturnType<typeof sharpModule.default>["metadata"]>>;
    try {
      metadata = await sharpModule.default(data, { limitInputPixels: 40_000_000 }).metadata();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw createDocumentError(`Corrupted or unreadable image: ${msg.slice(0, 200)}`, "CORRUPT_DOCUMENT");
    }

    const pageCount = type === "tiff" ? (metadata.pages ?? 1) : 1;
    const maxPages = Number(process.env.MAX_DOCUMENT_PAGES ?? 2_000);
    if (pageCount > maxPages) {
      throw createDocumentError(
        `Image document exceeds the ${maxPages} page limit (${pageCount} pages)`,
        "PAGE_LIMIT_EXCEEDED"
      );
    }

    await onProgressTotal?.(pageCount);

    const { createWorker } = await import("tesseract.js");
    const worker = await createWorker(process.env.OCR_LANG ?? "eng", undefined, {
      langPath: process.env.OCR_LANG_PATH,
      cachePath: process.env.OCR_CACHE_PATH,
    });
    try {
      for (let page = 0; page < pageCount; page++) {
        if (skipPages.has(page + 1)) continue;
        let pipeline = sharpModule
          .default(data, { page, limitInputPixels: 40_000_000 })
          .rotate()
          .grayscale()
          .normalize()
          .sharpen();

        // Upscale low-resolution scans (< 1000px wide) to improve OCR legibility on poor-quality images
        if (metadata.width && metadata.width > 0 && metadata.width < 1000) {
          const targetWidth = Math.min(1800, metadata.width * 2);
          pipeline = pipeline.resize({ width: targetWidth, withoutEnlargement: false });
        }

        const normalized = await pipeline.png().toBuffer();
        const result = await worker.recognize(normalized);
        yield {
          number: page + 1,
          text: result.data.text.trim(),
          source: "ocr",
          metadata: {
            confidence: result.data.confidence,
            width: metadata.width ?? null,
            height: metadata.height ?? null,
          },
        };
      }
      return;
    } finally {
      await worker.terminate();
    }
  }

  throw createDocumentError(`Unsupported document type: ${type}`, "UNSUPPORTED_TYPE", 415);
}

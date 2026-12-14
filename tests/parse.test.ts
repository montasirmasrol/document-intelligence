import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { parseDocument } from "@/lib/documents/parse";

describe("spreadsheet and CSV adapters", () => {
  it("parses CSV rows into a searchable text segment", async () => {
    const segments = [];
    for await (const segment of parseDocument("csv", Buffer.from("Invoice,Total\nA-1,24.50\n"))) segments.push(segment);
    expect(segments).toHaveLength(1);
    expect(segments[0].text).toContain("A-1 | 24.50");
    expect(segments[0].metadata?.rowCount).toBe(2);
  });

  it("parses every workbook sheet and preserves sheet metadata", async () => {
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([["Invoice", "Total"], ["A-1", 24.5]]), "January");
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([["Invoice", "Total"], ["B-2", 31]]), "February");
    const data = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" }) as Buffer;
    const segments = [];
    for await (const segment of parseDocument("xlsx", data)) segments.push(segment);
    expect(segments.map((segment) => segment.metadata?.sheet)).toEqual(["January", "February"]);
    expect(segments[1].text).toContain("B-2 | 31");
  });
});

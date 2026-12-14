import { describe, expect, it } from "vitest";
import { detectType } from "@/lib/documents/detect";

describe("document type detection", () => {
  it("detects a PDF from its content signature", () => {
    expect(detectType("invoice.pdf", Buffer.from("%PDF-1.7\n"))).toMatchObject({ type: "pdf", mime: "application/pdf" });
  });

  it("accepts common TIFF and JPEG extension aliases", () => {
    expect(detectType("scan.tif", Buffer.from([0x49,0x49,0x2a,0x00])).type).toBe("tiff");
    expect(detectType("scan.jpeg", Buffer.from([0xff,0xd8,0xff,0x00])).type).toBe("jpg");
  });

  it("rejects a mismatched extension and signature", () => {
    expect(() => detectType("invoice.pdf", Buffer.from("not a pdf"))).toThrow(/does not match/);
  });

  it("accepts a text CSV", () => {
    expect(detectType("rows.csv", Buffer.from("invoice,total\nINV-1,10.00\n")).type).toBe("csv");
  });
});

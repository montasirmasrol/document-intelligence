const signatures: Record<string, (b: Buffer) => boolean> = {
  pdf: (b) => b.subarray(0, 5).toString() === "%PDF-",
  png: (b) => b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
  jpg: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  tiff: (b) => ["49492a00", "4d4d002a", "49492b00", "4d4d002b"].includes(b.subarray(0, 4).toString("hex")),
  xls: (b) => b.subarray(0, 8).toString("hex") === "d0cf11e0a1b11ae1",
  xlsx: (b) => b.subarray(0, 4).toString("hex") === "504b0304",
};

export function detectType(filename: string, data: Buffer) {
  const ext = filename.toLowerCase().split(".").pop() ?? "";
  for (const [type, test] of Object.entries(signatures)) if (test(data)) {
    const extensionMatches = type === ext || (type === "jpg" && ext === "jpeg") || (type === "tiff" && ext === "tif");
    if (!extensionMatches) throw new Error("File extension does not match its content");
    return { type, mime: ({pdf:"application/pdf",png:"image/png",jpg:"image/jpeg",tiff:"image/tiff",xls:"application/vnd.ms-excel",xlsx:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"} as Record<string,string>)[type] };
  }
  if (["csv"].includes(ext) && !data.subarray(0, 4096).includes(0)) return { type: "csv", mime: "text/csv" };
  throw new Error("File content does not match a supported PDF, image, Excel, or CSV type");
}

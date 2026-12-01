import { imageSize } from "image-size";
import { readFile, open } from "node:fs/promises";
import { basename, extname } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { DOMParser } from "@xmldom/xmldom";
import yauzl from "yauzl";
import type { FileVersion } from "./file-contract.ts";

const maxTextBytes = 65_536;
const maxDocumentBytes = 12 * 1024 * 1024;
const maxEntries = 1500;
const maxExpandedBytes = 48 * 1024 * 1024;
const maxXmlBytes = 5 * 1024 * 1024;
const maxSections = 100;
type Extraction = { mediaType: string; extraction: FileVersion["extraction"]; text?: string };

const textTypes: Record<string, string> = {
  txt: "text/plain", md: "text/markdown", markdown: "text/markdown", csv: "text/csv",
  tsv: "text/tab-separated-values", json: "application/json",
  js: "text/plain", jsx: "text/plain", mjs: "text/plain", cjs: "text/plain", ts: "text/plain", tsx: "text/plain",
  py: "text/plain", rb: "text/plain", java: "text/plain", cs: "text/plain", c: "text/plain", cpp: "text/plain",
  h: "text/plain", go: "text/plain", rs: "text/plain", sh: "text/plain", sql: "text/plain",
  yml: "text/plain", yaml: "text/plain", toml: "text/plain", xml: "text/plain", html: "text/plain", css: "text/plain",
};
const officeTypes: Record<string, string> = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
const utf8 = new TextDecoder("utf-8", { fatal: true });
const limited = () => new Error("extraction_limit");
function cleaned(value: string) { return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ""); }
function bound(value: string, bytes: number) {
  const data = Buffer.from(value);
  if (data.length <= bytes) return value;
  let end = bytes;
  while ((data[end] & 0xC0) === 0x80) end--;
  return data.subarray(0, end).toString("utf8");
}
function finish(mediaType: string, raw: string, shortened = false): Extraction {
  const value = cleaned(raw).trim();
  const text = bound(value, maxTextBytes);
  if (!text) return { mediaType, extraction: shortened ? "limited" : "no_text" };
  return { mediaType, extraction: shortened || text !== value ? "limited" : "ready", text };
}

async function zipEntries(path: string, select: (name: string) => boolean) {
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) => yauzl.open(path,
    { lazyEntries: true, autoClose: true, strictFileNames: true, validateEntrySizes: true },
    (error, value) => error ? reject(error) : resolve(value)));
  try {
    if (zip.entryCount > maxEntries) throw limited();
    return await new Promise<Map<string, string>>((resolve, reject) => {
      const files = new Map<string, string>();
      const names = new Set<string>();
      let total = 0, selectedBytes = 0;
      zip.once("error", reject);
      zip.once("end", () => resolve(files));
      zip.on("entry", async (entry: yauzl.Entry) => {
        try {
          if (entry.isEncrypted() || names.has(entry.fileName)) throw Error("invalid_zip");
          names.add(entry.fileName);
          total += entry.uncompressedSize;
          if (total > maxExpandedBytes || entry.uncompressedSize > Math.max(65_536, 150 * entry.compressedSize)) throw limited();
          if (select(entry.fileName)) {
            selectedBytes += entry.uncompressedSize;
            if (entry.uncompressedSize > maxXmlBytes || selectedBytes > maxDocumentBytes) throw limited();
            const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) =>
              zip.openReadStream(entry, (error, reader) => error ? reject(error) : resolve(reader)));
            const chunks: Buffer[] = [];
            let size = 0;
            for await (const chunk of stream) {
              size += chunk.length;
              if (size > entry.uncompressedSize) throw limited();
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            }
            files.set(entry.fileName, utf8.decode(Buffer.concat(chunks)));
          }
          zip.readEntry();
        } catch (error) { reject(error); }
      });
      zip.readEntry();
    });
  } finally { zip.close(); }
}

function xml(raw: string | undefined) {
  if (!raw || /<!DOCTYPE|<!ENTITY/i.test(raw)) throw Error("invalid_xml");
  return new DOMParser({ onError: () => { throw Error("invalid_xml"); } }).parseFromString(raw, "application/xml");
}
function elements(node: ReturnType<typeof xml> | ReturnType<ReturnType<typeof xml>["createElement"]>, name: string) {
  return Array.from(node.getElementsByTagNameNS("*", name));
}
const joined = (node: Parameters<typeof elements>[0], name: string) => elements(node, name).map(entry => entry.textContent ?? "").join("");

async function officeText(path: string, extension: string) {
  const common = (name: string) => name === "[Content_Types].xml";
  const select = (name: string) => common(name) || (extension === "docx" ? name === "word/document.xml" :
    extension === "pptx" ? /^ppt\/slides\/slide\d+\.xml$/.test(name) :
      name === "xl/workbook.xml" || name === "xl/_rels/workbook.xml.rels" || name === "xl/sharedStrings.xml" || /^xl\/worksheets\/sheet\d+\.xml$/.test(name));
  const files = await zipEntries(path, select);
  xml(files.get("[Content_Types].xml"));
  if (extension === "docx") {
    const document = xml(files.get("word/document.xml"));
    const paragraphs = elements(document, "p").map(p => {
      const text = joined(p, "t");
      const style = elements(p, "pStyle")[0]?.getAttribute("w:val");
      return /^Heading[1-6]$/i.test(style ?? "") ? `${"#".repeat(Number(style!.at(-1)))} ${text}` : text;
    });
    return { text: paragraphs.join("\n"), shortened: false };
  }
  if (extension === "pptx") {
    const slides = [...files.keys()].filter(key => key.startsWith("ppt/")).sort((a, b) =>
      Number(basename(a).match(/\d+/)?.[0]) - Number(basename(b).match(/\d+/)?.[0]));
    if (!slides.length) throw Error("invalid_pptx");
    return { text: slides.slice(0, maxSections).map(key => `Slide ${basename(key).match(/\d+/)?.[0]}\n` +
      elements(xml(files.get(key)), "p").map(p => joined(p, "t")).join("\n")).join("\n\n"), shortened: slides.length > maxSections };
  }
  const workbook = xml(files.get("xl/workbook.xml"));
  const links = new Map(elements(xml(files.get("xl/_rels/workbook.xml.rels")), "Relationship").flatMap(entry => {
    const target = entry.getAttribute("Target")?.replace(/^\/?xl\//, "");
    const id = entry.getAttribute("Id");
    return id && entry.getAttribute("TargetMode") !== "External" && target && /^worksheets\/sheet\d+\.xml$/.test(target)
      ? [[id, `xl/${target}`] as const] : [];
  }));
  const shared = files.has("xl/sharedStrings.xml") ? elements(xml(files.get("xl/sharedStrings.xml")), "si").map(si => joined(si, "t")) : [];
  const sheets = elements(workbook, "sheet");
  if (!sheets.length) throw Error("invalid_xlsx");
  let output = "", shortened = sheets.length > maxSections;
  for (const sheet of sheets.slice(0, maxSections)) {
    const target = links.get(sheet.getAttribute("r:id") ?? "");
    if (!target) throw Error("invalid_xlsx_sheet");
    output += `\nSheet: ${sheet.getAttribute("name") ?? ""}\n`;
    for (const row of elements(xml(files.get(target)), "row")) {
      output += elements(row, "c").map(cell => {
        const value = joined(cell, "v");
        const type = cell.getAttribute("t");
        return type === "s" ? shared[Number(value)] ?? "" : type === "inlineStr" ? joined(cell, "t") : value;
      }).join("\t") + "\n";
      if (output.length > maxTextBytes) { shortened = true; break; }
    }
    if (output.length > maxTextBytes) break;
  }
  return { text: output, shortened };
}

async function pdfText(path: string) {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = getDocument({ data: new Uint8Array(await readFile(path)), disableFontFace: true,
    useSystemFonts: false, isOffscreenCanvasSupported: false, isImageDecoderSupported: false,
    stopAtErrors: true, useWasm: false, verbosity: 0 });
  task.onPassword = () => { void task.destroy(); };
  try {
    const document = await task.promise;
    let output = "", shortened = document.numPages > maxSections;
    for (let number = 1; number <= Math.min(maxSections, document.numPages); number++) {
      const page = await document.getPage(number);
      const content = await page.getTextContent();
      const text = content.items.flatMap(item => "str" in item ? [item.str + (item.hasEOL ? "\n" : " ")] : []).join("").trim();
      page.cleanup();
      if (text) output += `Page ${number}\n${text}\n\n`;
      if (output.length > maxTextBytes) { shortened = true; break; }
    }
    return { text: output, shortened };
  } finally { await task.destroy(); }
}

export async function extractFile(path: string, filename: string, size: number): Promise<Extraction> {
  const extension = extname(filename).slice(1).toLowerCase();
  const handle = await open(path, "r");
  const header = Buffer.alloc(32);
  const { bytesRead } = await handle.read(header).finally(() => handle.close());
  let mediaType = "application/octet-stream";
  if (bytesRead >= 24 && header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
    header.toString("ascii", 12, 16) === "IHDR" && header.readUInt32BE(16) && header.readUInt32BE(20)) mediaType = "image/png";
  else if (bytesRead >= 12 && header[0] === 255 && header[1] === 216 && header[2] === 255) mediaType = "image/jpeg";
  else if (bytesRead >= 20 && header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WEBP" &&
    header.readUInt32LE(4) + 8 === size && ["VP8 ", "VP8L", "VP8X"].includes(header.toString("ascii", 12, 16))) mediaType = "image/webp";
  if (mediaType.startsWith("image/")) {
    const file = await open(path, "r");
    try {
      const head = Buffer.alloc(Math.min(512 * 1024, size));
      const { bytesRead } = await file.read(head);
      const { width, height } = imageSize(head.subarray(0, bytesRead));
      if (!width || !height || width > 8000 || height > 8000 || width * height > 32_000_000) throw Error("image_dimensions");
      if (mediaType === "image/jpeg") {
        const trailer = Buffer.alloc(2);
        await file.read(trailer, 0, 2, size - 2);
        if (trailer.readUInt16BE() !== 0xffd9) throw Error("image_truncated");
      } else if (mediaType === "image/png") {
        const trailer = Buffer.alloc(12);
        await file.read(trailer, 0, 12, size - 12);
        if (trailer.toString("ascii", 4, 8) !== "IEND") throw Error("image_truncated");
      }
      return { mediaType, extraction: "unsupported" };
    } catch {
      return { mediaType: "application/octet-stream", extraction: "failed" };
    } finally { await file.close(); }
  }
  if (header.subarray(0, bytesRead).includes(Buffer.from("%PDF-"))) mediaType = "application/pdf";
  else if (Object.hasOwn(officeTypes, extension) && header[0] === 80 && header[1] === 75) mediaType = officeTypes[extension];
  else if (Object.hasOwn(textTypes, extension)) mediaType = textTypes[extension];
  else if (extension === "pdf" || Object.hasOwn(officeTypes, extension) || ["jpeg", "jpg", "png", "webp"].includes(extension))
    return { mediaType, extraction: "failed" };
  else return { mediaType, extraction: "unsupported" };
  if (size > maxDocumentBytes) return { mediaType, extraction: "limited" };
  try {
    if (mediaType === "application/pdf" || Object.hasOwn(officeTypes, extension) && mediaType === officeTypes[extension]) {
      const result = mediaType === "application/pdf" ? await pdfText(path) : await officeText(path, extension);
      return finish(mediaType, result.text, result.shortened);
    }
    const value = utf8.decode(await readFile(path));
    if (value.includes("\0")) throw Error("invalid_text");
    if (extension === "json") JSON.parse(value);
    return finish(mediaType, value);
  } catch (error) {
    return { mediaType, extraction: error instanceof Error && error.message === "extraction_limit" ? "limited" : "failed" };
  }
}

if (parentPort) {
  const { path, filename, size } = workerData as { path: string; filename: string; size: number };
  void extractFile(path, filename, size).then(value => parentPort?.postMessage(value));
}

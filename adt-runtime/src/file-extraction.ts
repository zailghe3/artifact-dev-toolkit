import { imageSize } from "image-size";
import { readFile, open } from "node:fs/promises";
import { extname } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { DOMParser } from "@xmldom/xmldom";
import yauzl from "yauzl";
import { MAX_EXTRACTED_TEXT_BYTES, type FileVersion } from "./file-contract.ts";

const maxTextBytes = MAX_EXTRACTED_TEXT_BYTES;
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
function finish(mediaType: string, raw: string, shortened = false, structured = false): Extraction {
  const safe = cleaned(raw);
  const value = structured ? safe.replace(/^\n+|\n+$/g, "") : safe.trim();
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

type XmlElement = ReturnType<ReturnType<typeof xml>["createElement"]>;
function children(node: XmlElement, name?: string) {
  return Array.from(node.childNodes).filter((child): child is XmlElement =>
    child.nodeType === 1 && (!name || (child as XmlElement).localName === name));
}
function relationshipId(element: XmlElement) {
  return element.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "id") ??
    element.getAttributeNS("http://purl.oclc.org/ooxml/officeDocument/relationships", "id") ?? element.getAttribute("r:id");
}
function officeLinks(raw: string | undefined, root: "ppt" | "xl", folder: "slides" | "worksheets") {
  const pattern = new RegExp(`^${folder}/[a-zA-Z0-9_-]+\\.xml$`);
  const links = new Map<string, string | null>();
  for (const entry of elements(xml(raw), "Relationship")) {
    const id = entry.getAttribute("Id"), mode = entry.getAttribute("TargetMode");
    if (!id || links.has(id)) throw Error("invalid_relationship");
    const type = entry.getAttribute("Type");
    const kind = folder === "slides" ? "slide" : "worksheet";
    const expectedType = !type || ["http://schemas.openxmlformats.org/officeDocument/2006/relationships/",
      "http://purl.oclc.org/ooxml/officeDocument/relationships/"].some(prefix => type === prefix + kind);
    const rawTarget = entry.getAttribute("Target") ?? "";
    const absolute = rawTarget.startsWith("/");
    const target = absolute && rawTarget.startsWith(`/${root}/`) ? rawTarget.slice(root.length + 2) : rawTarget;
    links.set(id, expectedType && (!mode || mode === "Internal") && (!absolute || target !== rawTarget) && pattern.test(target)
      ? `${root}/${target}` : null);
  }
  return links;
}
function wordParagraph(paragraph: XmlElement) {
  const text = joined(paragraph, "t");
  const style = elements(paragraph, "pStyle")[0]?.getAttribute("w:val");
  return /^Heading[1-6]$/i.test(style ?? "") ? `${"#".repeat(Number(style!.at(-1)))} ${text}` : text;
}

function spreadsheetRow(row: XmlElement, rowNumber: number, shared: string[]) {
  const maxColumns = 1024;
  const cells = new Map<number, string>();
  let nextColumn = 1, width = 0, shortened = false;
  for (const cell of children(row, "c")) {
    const coordinate = cell.getAttribute("r");
    let column = nextColumn;
    if (coordinate !== null) {
      const match = /^([A-Z]{1,3})([1-9][0-9]{0,6})$/.exec(coordinate);
      if (!match || Number(match[2]) !== rowNumber) throw Error("invalid_xlsx_cell");
      column = [...match[1]].reduce((value, letter) => value * 26 + letter.charCodeAt(0) - 64, 0);
    }
    if (column > 16_384 || cells.has(column)) throw Error("invalid_xlsx_cell");
    nextColumn = column + 1;
    const value = joined(cell, "v"), type = cell.getAttribute("t");
    const text = type === "s" ? (/^\d+$/.test(value) ? shared[Number(value)] ?? "" : "") :
      type === "inlineStr" ? joined(cell, "t") : value;
    cells.set(column, text);
    if (column > maxColumns) shortened = true;
    else width = Math.max(width, column);
  }
  const fields = new Array<string>(width).fill("");
  let size = 0, length = 0;
  for (let column = 1; column <= width; column++) {
    const field = cells.get(column) ?? "";
    // Quoting keeps text with embedded tabs or newlines in one TSV cell.
    const formatted = /[\t\r\n"]/.test(field) ? `"${field.replaceAll('"', '""')}"` : field;
    size += Buffer.byteLength(formatted) + 1;
    if (size > maxTextBytes) { shortened = true; break; }
    fields[length++] = formatted;
  }
  return { text: fields.slice(0, length).join("\t"), shortened };
}

async function officeText(path: string, extension: string) {
  const select = (name: string) => name === "[Content_Types].xml" || (extension === "docx" ? name === "word/document.xml" :
    extension === "pptx" ? name === "ppt/presentation.xml" || name === "ppt/_rels/presentation.xml.rels" ||
      /^ppt\/slides\/[a-zA-Z0-9_-]+\.xml$/.test(name) :
      name === "xl/workbook.xml" || name === "xl/_rels/workbook.xml.rels" || name === "xl/sharedStrings.xml" ||
      /^xl\/worksheets\/[a-zA-Z0-9_-]+\.xml$/.test(name));
  const files = await zipEntries(path, select);
  xml(files.get("[Content_Types].xml"));
  if (extension === "docx") {
    const body = elements(xml(files.get("word/document.xml")), "body")[0];
    if (!body) throw Error("invalid_docx");
    const blocks = children(body).flatMap(block => {
      if (block.localName === "p") return [wordParagraph(block)];
      if (block.localName !== "tbl") return [];
      return ["Table", ...children(block, "tr").map(row => children(row, "tc").map(cell =>
        children(cell, "p").map(wordParagraph).join(" / ")).join("\t")), "End table"];
    });
    return { text: blocks.join("\n"), shortened: false };
  }
  if (extension === "pptx") {
    const presentation = xml(files.get("ppt/presentation.xml"));
    const links = officeLinks(files.get("ppt/_rels/presentation.xml.rels"), "ppt", "slides");
    const root = presentation.documentElement;
    if (root?.localName !== "presentation") throw Error("invalid_pptx");
    const list = children(root, "sldIdLst")[0];
    const slides = list ? children(list, "sldId") : [];
    if (!slides.length) throw Error("invalid_pptx");
    const seen = new Set<string>();
    let output = "", shortened = slides.length > maxSections;
    for (const [index, slide] of slides.entries()) {
      const target = links.get(relationshipId(slide) ?? "");
      if (!target || !files.has(target) || seen.has(target)) throw Error("invalid_pptx_slide");
      seen.add(target);
      if (index >= maxSections || Buffer.byteLength(output) >= maxTextBytes) { shortened = true; continue; }
      const slidePart = xml(files.get(target));
      if (slidePart.documentElement?.localName !== "sld") throw Error("invalid_pptx_slide");
      const text = elements(slidePart, "p").map(p => joined(p, "t")).join("\n");
      output += `Slide ${index + 1}\n${text}\n\n`;
    }
    return { text: output, shortened };
  }
  const workbook = xml(files.get("xl/workbook.xml"));
  const links = officeLinks(files.get("xl/_rels/workbook.xml.rels"), "xl", "worksheets");
  const shared = files.has("xl/sharedStrings.xml") ? elements(xml(files.get("xl/sharedStrings.xml")), "si").map(si => joined(si, "t")) : [];
  const sheets = elements(workbook, "sheet");
  if (!sheets.length) throw Error("invalid_xlsx");
  let output = "", shortened = sheets.length > maxSections;
  const seen = new Set<string>();
  for (const [index, sheet] of sheets.entries()) {
    const target = links.get(relationshipId(sheet) ?? "");
    if (!target || !files.has(target) || seen.has(target)) throw Error("invalid_xlsx_sheet");
    seen.add(target);
    if (index >= maxSections || Buffer.byteLength(output) > maxTextBytes) { shortened = true; continue; }
    output += `\nSheet: ${sheet.getAttribute("name") ?? ""}\n`;
    const rows = elements(xml(files.get(target)), "sheetData")[0];
    if (!rows) throw Error("invalid_xlsx");
    let priorRow = 0;
    for (const row of children(rows, "row")) {
      const coordinate = row.getAttribute("r");
      const firstCellRow = children(row, "c").map(cell => cell.getAttribute("r")).find(Boolean)?.match(/^[A-Z]{1,3}([1-9][0-9]{0,6})$/)?.[1];
      const rowNumber = coordinate === null ? firstCellRow ? Number(firstCellRow) : priorRow + 1 :
        /^[1-9][0-9]{0,6}$/.test(coordinate) ? Number(coordinate) : 0;
      if (rowNumber <= priorRow || rowNumber > 1_048_576) throw Error("invalid_xlsx_row");
      if (rowNumber !== priorRow + 1) output += `[Row ${rowNumber}]\n`;
      priorRow = rowNumber;
      const values = spreadsheetRow(row, rowNumber, shared);
      output += values.text + "\n";
      shortened ||= values.shortened;
      if (Buffer.byteLength(output) > maxTextBytes) { shortened = true; break; }
    }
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
      return finish(mediaType, result.text, result.shortened, extension === "docx" || extension === "xlsx");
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

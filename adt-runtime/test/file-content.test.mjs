import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { crc32, deflateRawSync } from "node:zlib";
import test from "node:test";
import { extractFile } from "../dist/file-extraction.js";
import { progressAgentModel } from "../dist/agent-models.js";
import { configureObjectStorage } from "../dist/object-storage.js";
import { planDocumentContext } from "../dist/file-document-context.js";

function zip(files) {
  const locals = [], directory = [];
  let offset = 0;
  for (const [path, text] of Object.entries(files)) {
    const name = Buffer.from(path), contents = Buffer.from(text), compressed = deflateRawSync(contents);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(contents), 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(contents.length, 22);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(20, 4);
    local.copy(entry, 6, 4, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, name, compressed);
    directory.push(entry, name);
    offset += local.length + name.length + compressed.length;
  }
  const end = Buffer.alloc(22), central = Buffer.concat(directory);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(directory.length / 2, 8);
  end.writeUInt16LE(directory.length / 2, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}

function pdf(content) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 100] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const offsets = [];
  let output = "%PDF-1.4\n";
  for (const [index, object] of objects.entries()) {
    offsets.push(output.length);
    output += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const start = output.length;
  output += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(offset =>
    `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return Buffer.from(output);
}

test("optional storage configuration fails closed without blocking Runtime construction", () => {
  assert.deepEqual(configureObjectStorage({}), { failure: "storage_not_configured" });
  assert.deepEqual(configureObjectStorage({ ADT_RUNTIME_S3_ENDPOINT: "https://private-user:secret@example.test" }),
    { failure: "storage_configuration_invalid" });
});

test("file extraction recognises supported formats, rejects unsafe structures, and bounds output", async t => {
  const directory = await mkdtemp(join(tmpdir(), "adt-extraction-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  async function read(filename, content) {
    const bytes = Buffer.from(content);
    const path = join(directory, filename);
    await writeFile(path, bytes);
    return extractFile(path, filename, bytes.length);
  }

  assert.equal((await read("data.tsv", "a\tb\nc\td\n")).text, "a\tb\nc\td");
  assert.equal((await read("broken.json", "{ oh }")).extraction, "failed");
  assert.equal((await read("large.txt", "x".repeat(140_000))).text.length, 131_072);
  assert.equal((await read("unknown.bin", Buffer.from([0, 1, 2]))).extraction, "unsupported");

  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j1z8AAAAASUVORK5CYII=", "base64");
  assert.equal((await read("photo.dat", png)).mediaType, "image/png");
  assert.equal((await read("truncated.png", png.subarray(0, 29))).extraction, "failed");
  const bigDimensions = Buffer.from(png);
  bigDimensions.writeUInt32BE(40000, 16);
  assert.equal((await read("too-large.png", bigDimensions)).mediaType, "application/octet-stream");

  const marker = { "[Content_Types].xml": "<Types/>" };
  const word = "<w:document xmlns:w='urn:word'><w:body><w:p><w:pPr><w:pStyle w:val='Heading2'/></w:pPr><w:r><w:t>Plan</w:t></w:r></w:p>" +
    "<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Team</w:t></w:r></w:p></w:tc><w:tc/><w:tc><w:p><w:r><w:t>Status</w:t></w:r></w:p></w:tc></w:tr>" +
    "<w:tr><w:tc><w:p><w:r><w:t>Blue</w:t></w:r></w:p></w:tc><w:tc/><w:tc/></w:tr></w:tbl></w:body></w:document>";
  assert.match((await read("plan.docx", zip({ ...marker, "word/document.xml": word }))).text, /^## Plan\nTable\nTeam\t\tStatus\nBlue\t\t\nEnd table$/);
  assert.equal((await read("active.docx", zip({ ...marker, "word/document.xml": "<!DOCTYPE root><root/>" }))).extraction, "failed");
  assert.equal((await read("escape.docx", zip({ ...marker, "word/document.xml": word, "../escape.xml": "bad" }))).extraction, "failed");
  assert.equal((await read("bomb.docx", zip({ ...marker, "word/document.xml": "x".repeat(900_000) }))).extraction, "limited");
  const presentation = {
    ...marker,
    "ppt/presentation.xml": "<p:presentation xmlns:p='urn:p' xmlns:r='urn:rels'><p:sldIdLst><p:sldId r:id='budget'/><p:sldId r:id='intro'/></p:sldIdLst></p:presentation>",
    "ppt/_rels/presentation.xml.rels": "<Relationships><Relationship Id='intro' Target='slides/slide1.xml'/><Relationship Id='budget' Target='slides/slide8.xml'/></Relationships>",
    "ppt/slides/slide1.xml": "<p:sld xmlns:p='urn:p' xmlns:a='urn:a'><a:p><a:t>Introduction</a:t></a:p></p:sld>",
    "ppt/slides/slide8.xml": "<p:sld xmlns:p='urn:p' xmlns:a='urn:a'><a:p><a:t>Budget</a:t></a:p></p:sld>",
  };
  assert.equal((await read("review.pptx", zip(presentation))).text, "Slide 1\nBudget\n\nSlide 2\nIntroduction");
  assert.equal((await read("missing.pptx", zip({ ...presentation, "ppt/presentation.xml":
    presentation["ppt/presentation.xml"].replace("'budget'", "'missing'") }))).extraction, "failed");
  assert.equal((await read("external.pptx", zip({ ...presentation, "ppt/_rels/presentation.xml.rels":
    presentation["ppt/_rels/presentation.xml.rels"].replace("Target='slides/slide8.xml'", "Target='https://example.test' TargetMode='External'") }))).extraction, "failed");
  const workbook = {
    ...marker,
    "xl/workbook.xml": "<workbook xmlns:r='urn:rels'><sheets><sheet name='Plan' r:id='two'/><sheet name='Notes' r:id='one'/></sheets></workbook>",
    "xl/_rels/workbook.xml.rels": "<Relationships><Relationship Id='one' Target='worksheets/sheet1.xml'/><Relationship Id='two' Target='worksheets/sheet2.xml'/></Relationships>",
    "xl/worksheets/sheet1.xml": "<worksheet><sheetData><row r='1'><c r='A1' t='inlineStr'><is><t>Note</t></is></c></row></sheetData></worksheet>",
    "xl/worksheets/sheet2.xml": "<worksheet><sheetData><row r='2'><c r='C2'><f>[External]S!A1+1</f><v>7</v></c>" +
      "<c r='A2' t='inlineStr'><is><t>Ready</t></is></c></row><row r='5'><c r='B5'><f>UNCOMPUTED()</f></c><c r='C5'/></row></sheetData></worksheet>",
  };
  assert.equal((await read("cells.xlsx", zip(workbook))).text, "Sheet: Plan\n[Row 2]\nReady\t\t7\n[Row 5]\n\t\t\n\nSheet: Notes\nNote");
  assert.equal((await read("invalid.xlsx", zip({ ...workbook, "xl/worksheets/sheet2.xml":
    workbook["xl/worksheets/sheet2.xml"].replace("C2", "C3") }))).extraction, "failed");
  assert.equal((await read("sparse.xlsx", zip({ ...workbook, "xl/worksheets/sheet2.xml":
    workbook["xl/worksheets/sheet2.xml"].replace("C2", "XFD2") }))).extraction, "limited");
  assert.equal((await read("notes.pdf", pdf("BT /F1 12 Tf 25 50 Td (Evidence) Tj ET"))).text, "Page 1\nEvidence");
  assert.equal((await read("scanned.pdf", pdf(""))).extraction, "no_text");
});

test("document coverage shares encoded capacity and preserves historical UTF-8 ranges", () => {
  const short = { text: "small", limited: false };
  const large = { text: '"'.repeat(50), limited: false };
  const selected = { text: "aβ UTF-8 passage", limited: false, excerpt: { start: 1, end: 3 } };
  const [first, second, third] = planDocumentContext([short, large, selected], 42);
  assert.equal(first.text, short.text);
  assert.equal(second.text, '"'.repeat(17));
  assert.equal(second.requiresAcknowledgement, true);
  assert.equal(third.text, "β");
  assert.equal(third.requiresAcknowledgement, false);
  assert.throws(() => planDocumentContext([{ ...selected, excerpt: { start: 2, end: 3 } }]), /file_excerpt_invalid/);

  const historical = { ...large, excerpt: { start: 0, end: 50 }, historical: true };
  const [retained] = planDocumentContext([historical], 96);
  assert.equal(retained.text, historical.text);
  assert.equal(retained.contextBudget, 100);
  assert.throws(() => planDocumentContext([historical, short], 96), /file_document_context_limit/);
});

test("Anthropic and Ollama receive typed images only with model support", async () => {
  const base = { version: 1, model: "claude-sonnet-4-6", instructions: "Handle untrusted content.", turn: 1,
    conversation: [{ role: "user", text: "Describe it." }], tools: [], options: {}, timeoutMs: 5000 };
  const image = { mediaType: "image/png", base64: "AQID" };
  const payloads = [];
  const anth = { fetcher: async (_url, init) => {
    payloads.push(JSON.parse(init.body));
    return Response.json({ type: "message", content: [{ type: "text", text: "An image." }], stop_reason: "end_turn" });
  }, images: [image] };
  const result = await progressAgentModel({ ...base, provider: "anthropic-messages" }, "fixture", new Set(), anth);
  assert.equal(result.text, "An image.");
  assert.deepEqual(payloads[0].messages, [{ role: "user", content: [{ type: "text", text: "Describe it." },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "AQID" } }] }]);
  await assert.rejects(progressAgentModel({ ...base, model: "unverified", provider: "anthropic-messages" }, "fixture", new Set(), anth),
    error => error.category === "provider_api_unsupported");
  assert.equal(payloads.length, 1);

  const calls = [];
  const ollama = { ...base, provider: "ollama-chat", model: "vision-fixture", configuration: { baseUrl: "http://ollama:11434", authMode: "none" } };
  let available = true;
  const local = { images: [image], fetcher: async (url, init) => {
    calls.push([String(url), JSON.parse(init.body)]);
    return String(url).endsWith("/api/show") ? Response.json({ capabilities: available ? ["vision"] : ["completion"] }) :
      Response.json({ done: true, message: { content: "Found it." } });
  } };
  const allowed = new Set(["http://ollama:11434"]);
  assert.equal((await progressAgentModel(ollama, "", allowed, local)).text, "Found it.");
  assert.deepEqual(calls[1][1].messages.at(-1), { role: "user", content: "Describe it.", images: ["AQID"] });
  available = false;
  await assert.rejects(progressAgentModel(ollama, "", allowed, local), error => error.category === "provider_api_unsupported");
  assert.equal(calls.length, 3);
});

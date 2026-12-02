import { DOCUMENT_CONTEXT_BYTES, type FileExcerpt } from "./file-contract.ts";

const utf8 = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export const textBytes = (value: string) => utf8.encode(value).length;
// Count the bytes in the JSON string's contents. Escapes consume model input too.
const documentCost = (value: string) => textBytes(JSON.stringify(value)) - 2;
export type DocumentSource = { text: string; limited: boolean; excerpt?: FileExcerpt; historical?: boolean };

export function excerptText(text: string, range: FileExcerpt) {
  const bytes = utf8.encode(text);
  if (range.start < 0 || range.end <= range.start || range.end > bytes.length) throw new Error("file_excerpt_invalid");
  try { return decoder.decode(bytes.subarray(range.start, range.end)); }
  catch { throw new Error("file_excerpt_invalid"); }
}

export function planDocumentContext(sources: DocumentSource[], budget = DOCUMENT_CONTEXT_BYTES) {
  const entries = sources.map(source => {
    const extractedBytes = textBytes(source.text);
    const text = source.excerpt ? excerptText(source.text, source.excerpt) : source.text;
    if (!text.trim() && !source.historical) throw new Error("file_excerpt_invalid");
    return { source, extractedBytes, text, cost: documentCost(text) };
  });
  const explicit = entries.filter(entry => entry.source.excerpt);
  // Earlier releases could admit more than this budget when many prefixes needed JSON escaping.
  // Keep those exact ranges, leaving new selections subject to the current allowance.
  const historicalCost = explicit.reduce((sum, entry) => sum + (entry.source.historical ? entry.cost : 0), 0);
  const contextBudget = Math.max(budget, historicalCost);
  const remaining = contextBudget - explicit.reduce((sum, entry) => sum + entry.cost, 0);
  if (remaining < 0) throw new Error("file_document_context_limit");
  const automatic = entries.filter(entry => !entry.source.excerpt);

  // Give small documents their full text and share the remaining capacity among larger documents.
  const costs = automatic.map(entry => entry.cost).sort((a, b) => a - b);
  let available = remaining;
  let fairShare = remaining;
  for (let index = 0; index < costs.length; index++) {
    fairShare = Math.floor(available / (costs.length - index));
    if (costs[index] > fairShare) break;
    available -= costs[index];
  }
  return entries.map(({ source, extractedBytes, text, cost }) => {
    let included = text;
    if (!source.excerpt && cost > fairShare) {
      let used = 0, length = 0;
      for (const character of text) {
        used += documentCost(character);
        if (used > fairShare) break;
        length += character.length;
      }
      included = text.slice(0, length);
    }
    // Every selected document needs some usable content. An empty share requires a new selection.
    if (!included.trim() && !source.historical) throw new Error("file_document_context_limit");
    const start = source.excerpt?.start ?? 0;
    const end = start + textBytes(included);
    const shortened = source.limited || start !== 0 || end !== extractedBytes;
    return { text: included, start, end, extractedBytes, shortened, contextBudget,
      requiresAcknowledgement: shortened && !source.excerpt && !source.historical };
  });
}

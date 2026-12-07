import { imageTypes } from "../adt-runtime/src/file-contract.ts";

const pasteAttachmentBytes = 16 * 1024;
const imageDataUrl = /^data:image\/[\w.+-]+;base64,[a-z0-9+/=\s]+$/i;

export function clipboardAttachments(data: DataTransfer, usedNames: Iterable<string>) {
  // The files and items views usually describe the same clipboard payload.
  const reported = data.files.length ? Array.from(data.files) : Array.from(data.items)
    .flatMap(item => item.kind === "file" ? item.getAsFile() ?? [] : []);
  const files = [...new Set(reported)];
  const plain = data.getData("text/plain");
  const imagePayload = files.some(file => imageTypes.some(type => file.type === type)) && imageDataUrl.test(plain.trim());
  if (imagePayload) return { files, consume: true };

  if (new TextEncoder().encode(plain).length >= pasteAttachmentBytes) {
    const taken = new Set([...usedNames, ...files.map(file => file.name)]);
    let name = "Pasted text.txt";
    for (let index = 2; taken.has(name); index++) name = `Pasted text (${index}).txt`;
    files.push(new File([plain], name, { type: "text/plain" }));
    return { files, consume: true };
  }
  return { files, consume: false };
}

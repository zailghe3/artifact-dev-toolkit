import assert from "node:assert/strict";
import test from "node:test";
import { clipboardAttachments } from "../lib/conversation-clipboard.ts";

function clipboard(plain, files = [], items = files.map(file => ({ kind: "file", getAsFile: () => file }))) {
  return { getData: type => type === "text/plain" ? plain : "", files, items };
}

test("clipboard text stays in the editor until the paste reaches the attachment threshold", async () => {
  const short = clipboardAttachments(clipboard("ordinary paste"), []);
  assert.deepEqual(short, { consume: false, files: [] });
  const plain = "é".repeat(8192);
  const { files, consume } = clipboardAttachments(clipboard(plain), ["Pasted text.txt"]);
  assert.equal(consume, true);
  assert.equal(files.length, 1);
  assert.equal(files[0].name, "Pasted text (2).txt");
  assert.equal(files[0].type, "text/plain");
  assert.equal(await files[0].text(), plain);
});

test("clipboard files use one browser representation and retain accompanying text", () => {
  const image = new File(["image"], "Screenshot.png", { type: "image/png" });
  const document = new File(["notes"], "Notes.txt", { type: "text/plain" });
  assert.deepEqual(clipboardAttachments(clipboard("A caption", [image, document]), []),
    { consume: false, files: [image, document] });
  const itemOnly = clipboard("data:image/png;base64,aW1hZ2U=", [], [{ kind: "file", getAsFile: () => image }]);
  assert.deepEqual(clipboardAttachments(itemOnly, []), { consume: true, files: [image] });
});

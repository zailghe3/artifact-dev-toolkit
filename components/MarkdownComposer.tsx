"use client";

import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import { Markdown } from "@tiptap/markdown";
import StarterKit from "@tiptap/starter-kit";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { MAX_CONVERSATION_INPUT_BYTES } from "../adt-runtime/src/conversation-contract.ts";
import { buttonStyles } from "./Ui";

const elements = new Set(["P", "DIV", "SPAN", "B", "STRONG", "I", "EM", "S", "DEL", "STRIKE", "PRE", "CODE", "OL", "UL", "LI",
  "A", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "BR", "HR"]);
const discarded = new Set(["SCRIPT", "STYLE", "IFRAME", "SVG", "MATH", "IMG", "VIDEO", "AUDIO", "OBJECT", "EMBED", "LINK", "META", "TEMPLATE"]);
function safeHref(href: string) {
  const value = href.trim();
  return !/[\u0000-\u0020\\]/.test(value) && /^(https?:\/\/|mailto:|#|\/(?!\/))/i.test(value);
}
function cleanPastedHtml(html: string) {
  const fragment = document.createElement("template");
  fragment.innerHTML = html;
  function visit(node: Element) {
    if (discarded.has(node.tagName)) { node.remove(); return; }
    [...node.children].forEach(visit);
    if (!elements.has(node.tagName)) { node.replaceWith(...node.childNodes); return; }
    for (const attribute of [...node.attributes]) {
      if (node.tagName === "A" && attribute.name === "href" && safeHref(attribute.value)) continue;
      if (node.tagName === "OL" && attribute.name === "start" && /^\d{1,5}$/.test(attribute.value)) continue;
      if (node.tagName === "CODE" && attribute.name === "class" && /^language-[\w-]{1,40}$/.test(attribute.value)) continue;
      node.removeAttribute(attribute.name);
    }
  }
  [...fragment.content.children].forEach(visit);
  return fragment.innerHTML;
}

type Props = {
  value: string; change: (value: string) => void; disabled?: boolean; label: string; placeholder?: string;
  addFiles?: (files: File[]) => void; onSend?: () => void;
};
const subscribe = () => () => undefined;
export function MarkdownComposer(props: Props) {
  const browser = useSyncExternalStore(subscribe, () => typeof window !== "undefined", () => false);
  return browser ? <RichComposer {...props} /> : <div className="min-w-0 flex-1"><textarea
    className="adt-composer-input block min-h-10 w-full resize-y rounded-lg bg-transparent px-2 py-1.5 text-base outline-none sm:text-sm"
    rows={2} value={props.value} aria-label={props.label} disabled={props.disabled} placeholder={props.placeholder}
    onChange={event => props.change(event.target.value)} /></div>;
}
function RichComposer(props: Props) {
  const [raw, setRaw] = useState(false);
  const [largePaste, setLargePaste] = useState<string>();
  const [link, setLink] = useState<string>();
  const [error, setError] = useState("");
  const latest = useRef(props);
  const canonical = useRef(props.value);
  const richValue = useRef(props.value);
  useEffect(() => { latest.current = props; });
  const record = (value: string) => {
    canonical.current = value;
    latest.current.change(value);
  };
  function intercept(data: DataTransfer | null) {
    if (!data || latest.current.disabled) return false;
    const files = Array.from(data.files).filter(file => ["image/jpeg", "image/png", "image/webp"].includes(file.type));
    if (files.length && latest.current.addFiles) { latest.current.addFiles(files); return true; }
    const content = data.getData("text/plain");
    if (content && new TextEncoder().encode(canonical.current + content).length > MAX_CONVERSATION_INPUT_BYTES) {
      if (latest.current.addFiles) setLargePaste(content);
      else setError("The pasted text exceeds the message size limit.");
      return true;
    }
    return false;
  }
  const editor = useEditor({
    extensions: [StarterKit.configure({ link: { openOnClick: false, autolink: false, linkOnPaste: false,
      isAllowedUri: safeHref, HTMLAttributes: { rel: "noopener noreferrer" } } }), Markdown],
    content: props.value,
    contentType: "markdown",
    immediatelyRender: false,
    editable: !props.disabled,
    editorProps: {
      attributes: { "aria-label": props.label, "aria-multiline": "true", role: "textbox",
        class: "adt-rich-input min-h-10 max-h-40 overflow-y-auto px-2 py-1.5 text-base outline-none sm:text-sm" },
      transformPastedHTML: cleanPastedHtml,
      handlePaste: (_view, event) => intercept(event.clipboardData),
      handleKeyDown: (_view, event) => {
        if (event.key !== "Enter" || (!event.ctrlKey && !event.metaKey) || event.isComposing || !latest.current.onSend) return false;
        latest.current.onSend();
        return true;
      },
    },
    onUpdate: ({ editor }) => {
      const value = editor.getMarkdown();
      richValue.current = value;
      record(value);
    },
  });
  const formatting = useEditorState({ editor, selector: ({ editor }) => editor && ({
    bold: editor.isActive("bold"), italic: editor.isActive("italic"), strike: editor.isActive("strike"),
  }) });
  useEffect(() => {
    if (props.value !== canonical.current) canonical.current = props.value;
    if (editor && !raw && props.value !== richValue.current) {
      editor.commands.setContent(props.value, { contentType: "markdown", emitUpdate: false });
      richValue.current = props.value;
    }
  }, [editor, props.value, raw]);
  useEffect(() => { editor?.setEditable(!props.disabled, false); }, [editor, props.disabled]);

  const tools = editor && [
    { name: "Bold", text: "B", active: formatting?.bold, run: () => editor.chain().focus().toggleBold().run() },
    { name: "Italic", text: "I", active: formatting?.italic, run: () => editor.chain().focus().toggleItalic().run() },
    { name: "Strikethrough", text: "S", active: formatting?.strike, run: () => editor.chain().focus().toggleStrike().run() },
    { name: "Heading", text: "H", run: () => editor.chain().focus().toggleHeading({ level: 2 }).run() },
    { name: "Bulleted list", text: "• List", run: () => editor.chain().focus().toggleBulletList().run() },
    { name: "Numbered list", text: "1. List", run: () => editor.chain().focus().toggleOrderedList().run() },
    { name: "Quote", text: "Quote", run: () => editor.chain().focus().toggleBlockquote().run() },
    { name: "Inline code", text: "Code", run: () => editor.chain().focus().toggleCode().run() },
    { name: "Code block", text: "Code block", run: () => editor.chain().focus().toggleCodeBlock().run() },
    { name: "Link", text: "Link", run: () => setLink(editor.getAttributes("link").href ?? "") },
    { name: "Undo", text: "Undo", run: () => editor.chain().focus().undo().run() },
    { name: "Redo", text: "Redo", run: () => editor.chain().focus().redo().run() },
  ];
  return <div className="min-w-0 flex-1">
    {editor && <div role="group" aria-label="Message formatting" className="flex flex-wrap gap-x-1 border-b border-border/70 pb-1">
      {!raw && tools?.map(tool => <button key={tool.name} type="button" className="rounded px-1.5 py-1 text-xs hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
        disabled={props.disabled} aria-label={tool.name} aria-pressed={tool.active} onMouseDown={event => event.preventDefault()}
        onClick={tool.run}>{tool.text}</button>)}
      <button type="button" className="rounded px-1.5 py-1 text-xs font-medium text-muted-foreground hover:bg-muted"
        aria-pressed={raw} onClick={() => setRaw(!raw)}>{raw ? "Rich text" : "Markdown"}</button>
    </div>}
    {link !== undefined && editor && <div className="flex flex-wrap items-center gap-2 py-1">
      <input className="adt-field flex-1" type="url" value={link} aria-label="Link URL" onChange={event => setLink(event.target.value)} />
      <button type="button" className={buttonStyles.subtle} disabled={props.disabled} onClick={() => {
        if (link && !safeHref(link)) { setError("Use an HTTP, HTTPS, mailto or local link."); return; }
        const command = editor.chain().focus().extendMarkRange("link");
        if (link) command.setLink({ href: link.trim() }).run();
        else command.unsetLink().run();
        setLink(undefined);
        setError("");
      }}>Apply link</button>
      <button type="button" className={buttonStyles.subtle} onClick={() => setLink(undefined)}>Cancel</button>
    </div>}
    {raw || !editor ? <textarea className="adt-composer-input block min-h-10 w-full resize-y rounded-lg bg-transparent px-2 py-1.5 text-base outline-none sm:text-sm"
      rows={2} maxLength={MAX_CONVERSATION_INPUT_BYTES} value={props.value} onChange={event => record(event.target.value)} aria-label={props.label}
      disabled={props.disabled} placeholder={props.placeholder} onPaste={event => { if (intercept(event.clipboardData)) event.preventDefault(); }}
      onKeyDown={event => {
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing && props.onSend) {
          event.preventDefault(); props.onSend();
        }
      }} /> : <div className="relative">
      {!props.value && props.placeholder && <span aria-hidden="true" className="pointer-events-none absolute px-2 py-1.5 text-sm text-muted-foreground">{props.placeholder}</span>}
      <EditorContent editor={editor} />
    </div>}
    {largePaste !== undefined && <div className="grid gap-1 border-t border-border p-2 text-sm" role="group" aria-label="Large pasted text">
      <p>This paste exceeds the message limit. Attach the complete pasted text as a file?</p>
      <div className="flex gap-2"><button type="button" className={buttonStyles.secondary} disabled={props.disabled} onClick={() => {
        props.addFiles?.([new File([largePaste], "Pasted text.txt", { type: "text/plain" })]); setLargePaste(undefined);
      }}>Attach pasted text</button><button type="button" className={buttonStyles.subtle} onClick={() => setLargePaste(undefined)}>Cancel</button></div>
    </div>}
    {(error || new TextEncoder().encode(props.value).length > MAX_CONVERSATION_INPUT_BYTES) &&
      <p role="alert" className="px-2 text-xs text-destructive">{error || "The message exceeds 64 KiB."}</p>}
  </div>;
}

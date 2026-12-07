"use client";

import { EditorContent, useEditor, useEditorState, type Editor } from "@tiptap/react";
import { Slice } from "@tiptap/pm/model";
import { Markdown } from "@tiptap/markdown";
import StarterKit from "@tiptap/starter-kit";
import { Maximize2, Minimize2, SlidersHorizontal } from "lucide-react";
import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { MAX_CONVERSATION_INPUT_BYTES } from "../adt-runtime/src/conversation-contract.ts";
import { clipboardAttachments } from "@/lib/conversation-clipboard";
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
  return fragment;
}

type Props = {
  value: string; change: (value: string) => void; disabled?: boolean; label: string; placeholder?: string;
  addFiles?: (files: File[]) => void; onSend?: () => void;
  attachmentNames?: string[]; attachmentControls?: ReactNode; advanced?: ReactNode; submit?: ReactNode;
};
const subscribe = () => () => undefined;
export function MarkdownComposer(props: Props) {
  const browser = useSyncExternalStore(subscribe, () => typeof window !== "undefined", () => false);
  return browser ? <RichComposer {...props} /> : <ComposerLayout {...props}><textarea
    className="adt-composer-input block w-full resize-none bg-transparent outline-none"
    rows={2} value={props.value} aria-label={props.label} disabled={props.disabled} placeholder={props.placeholder}
    onChange={event => props.change(event.target.value)} /></ComposerLayout>;
}

function ComposerLayout({ children, advanced, attachmentControls, formatting, submit }: Props & {
  children: ReactNode; formatting?: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const [options, setOptions] = useState(false);
  const panelId = useId();
  const optionsButton = useRef<HTMLButtonElement>(null);
  return <div className="adt-composer-card" data-expanded={expanded}>
    {children}
    <div className="flex min-w-0 flex-wrap items-center gap-0.5">
      {attachmentControls}
      {(advanced || formatting) && <button ref={optionsButton} type="button" title="Options" aria-label="Options"
        className={buttonStyles.subtle} aria-expanded={options} aria-controls={panelId} onClick={() => setOptions(!options)}>
        <SlidersHorizontal size={16} aria-hidden="true" /><span className="hidden sm:inline">Options</span>
      </button>}
      {(advanced || formatting) && <div id={panelId} hidden={!options} className="adt-composer-popover z-10"
        onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); setOptions(false); optionsButton.current?.focus(); } }}>
        <div className="grid gap-2">{advanced}{formatting}</div>
      </div>}
      <button type="button" className={`${buttonStyles.subtle} ml-auto`} aria-label="Expand message editor"
        title={expanded ? "Collapse message editor" : "Expand message editor"} aria-pressed={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? <Minimize2 size={16} aria-hidden="true" /> : <Maximize2 size={16} aria-hidden="true" />}
      </button>
      {submit}
    </div>
  </div>;
}

function RichComposer(props: Props) {
  const [raw, setRaw] = useState(false);
  const [link, setLink] = useState<string>();
  const [error, setError] = useState("");
  const latest = useRef(props);
  const richValue = useRef(props.value);
  const pastedNames = useRef(new Set<string>());
  useEffect(() => { latest.current = props; });
  function attachPaste(event: ClipboardEvent, rich: boolean) {
    const { addFiles, attachmentNames, disabled } = latest.current;
    const data = event.clipboardData;
    if (!data || disabled || !addFiles) return false;
    const { files, consume } = clipboardAttachments(data, [...(attachmentNames ?? []), ...pastedNames.current]);
    if (!files.length) return false;
    files.forEach(file => pastedNames.current.add(file.name));
    addFiles(files);
    const html = data.getData("text/html");
    const text = data.getData("text/plain") || data.getData("text/uri-list");
    // Let the editor place accompanying text at the cursor and sanitize any HTML.
    if (!consume && (text || rich && html && cleanPastedHtml(html).content.textContent?.trim())) return false;
    event.preventDefault();
    return true;
  }
  const editor: Editor | null = useEditor({
    extensions: [StarterKit.configure({ link: { openOnClick: false, autolink: false, linkOnPaste: false,
      isAllowedUri: safeHref, HTMLAttributes: { rel: "noopener noreferrer" } } }), Markdown],
    content: props.value,
    contentType: "markdown",
    immediatelyRender: false,
    editable: !props.disabled,
    editorProps: {
      attributes: { "aria-label": props.label, "aria-multiline": "true", role: "textbox",
        class: "adt-rich-input adt-composer-input outline-none" },
      transformPastedHTML: html => cleanPastedHtml(html).innerHTML,
      handleDOMEvents: { paste: (_view, event) => attachPaste(event, true) },
      handlePaste: (view, event) => {
        const data = event.clipboardData;
        const text = data?.getData("text/plain");
        if (!text || data?.getData("text/html") || view.state.selection.$from.parent.type.spec.code ||
          !editor?.markdown || /<[a-z!/]/i.test(text)) return false;
        const doc = view.state.schema.nodeFromJSON(editor.markdown.parse(text));
        let formatted = false;
        let unsafe = false;
        doc.descendants(node => {
          if ((node.type.name !== "paragraph" && !node.isText) || node.marks.length) formatted = true;
          if (node.marks.some(mark => mark.type.name === "link" && !safeHref(mark.attrs.href))) unsafe = true;
        });
        if (!formatted || unsafe) return false;
        view.dispatch(view.state.tr.replaceSelection(Slice.maxOpen(doc.content)).scrollIntoView().setMeta("paste", true));
        return true;
      },
      handleKeyDown: (_view, event) => {
        if (event.key !== "Enter" || (!event.ctrlKey && !event.metaKey) || event.isComposing || !latest.current.onSend) return false;
        latest.current.onSend();
        return true;
      },
    },
    onUpdate: ({ editor }) => {
      const value = editor.getMarkdown();
      richValue.current = value;
      latest.current.change(value);
    },
  });
  const formatting = useEditorState({ editor, selector: ({ editor }) => editor && ({
    bold: editor.isActive("bold"), italic: editor.isActive("italic"), strike: editor.isActive("strike"),
  }) });
  useEffect(() => {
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
  const formatControls = editor && <details className="text-sm">
    <summary className="cursor-pointer text-muted-foreground">Formatting</summary>
    <div role="group" aria-label="Message formatting" className="mt-1 flex flex-wrap gap-x-1">
      {!raw && tools?.map(tool => <button key={tool.name} type="button" className="rounded px-1.5 py-1 text-xs hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
        disabled={props.disabled} aria-label={tool.name} aria-pressed={tool.active} onMouseDown={event => event.preventDefault()}
        onClick={tool.run}>{tool.text}</button>)}
      <button type="button" className="rounded px-1.5 py-1 text-xs font-medium text-muted-foreground hover:bg-muted"
        disabled={props.disabled} aria-pressed={raw} onClick={() => setRaw(!raw)}>{raw ? "Rich text" : "Markdown"}</button>
    </div>
    {link !== undefined && <div className="flex flex-wrap items-center gap-2 py-1">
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
  </details>;
  return <ComposerLayout {...props} formatting={formatControls}>
    {raw || !editor ? <textarea className="adt-composer-input block w-full resize-none bg-transparent outline-none"
      rows={2} value={props.value} onChange={event => props.change(event.target.value)} aria-label={props.label}
      disabled={props.disabled} placeholder={props.placeholder} onPaste={event => attachPaste(event.nativeEvent, false)}
      onKeyDown={event => {
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing && props.onSend) {
          event.preventDefault(); props.onSend();
        }
      }} /> : <div className="relative">
      {!props.value && props.placeholder && <span aria-hidden="true" className="adt-composer-placeholder">{props.placeholder}</span>}
      <EditorContent editor={editor} />
    </div>}
    {(error || new TextEncoder().encode(props.value).length > MAX_CONVERSATION_INPUT_BYTES) &&
      <p role="alert" className="px-2 text-xs text-destructive">{error || "The message exceeds 64 KiB."}</p>}
  </ComposerLayout>;
}

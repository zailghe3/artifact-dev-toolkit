"use client";

import { apiErrorMessage } from "@/lib/api-request";
import { BookOpen, FileCode2, FileText } from "lucide-react";
import type { Definition, ListItem, PhrasingContent, RootContent, TableCell, TableRow } from "mdast";
import { useRouter } from "next/navigation";
import { Fragment, useMemo, useState, type ReactNode } from "react";
import { remark } from "remark";
import remarkGfm from "remark-gfm";
import { CopyButton } from "@/components/CopyButton";
import { buttonStyles } from "@/components/Ui";
import { conversationRequest } from "@/lib/conversation-client";
import type { ResponseSection } from "@/lib/conversation-types";
import type { ResolvedEvidence, recommendationsVisualSchema } from "../adt-runtime/src/evidence-contract";
import type { z } from "zod";
import { parseVisual } from "../adt-runtime/src/workflow-presentation-contract";
import { WorkflowVisual } from "./WorkflowVisual";
import { WritingBlockView } from "./WritingBlock";
import { QuotePassage, referenceQuote, type ReferenceContext } from "./ConversationReferences";

const parser = remark().use(remarkGfm);
type RenderNode = RootContent | PhrasingContent | ListItem | TableCell | TableRow;

export function safeResponseHref(href: string) {
  if (!href || href.length > 8192 || /[\x00-\x20\x7f\\]/.test(href)) return;
  if (href.startsWith("#") || (href.startsWith("/") && !href.startsWith("//"))) return href;
  try {
    const url = new URL(href);
    if (["http:", "https:", "mailto:"].includes(url.protocol)) return url.href;
  } catch { /* Invalid or unsupported link. */ }
}

export function Markdown({ text }: { text: string }) {
  const root = useMemo(() => parser.parse(text), [text]);
  const definitions = new Map<string, Definition>();
  for (const item of root.children) if (item.type === "definition" && !definitions.has(item.identifier)) definitions.set(item.identifier, item);
  const children = (items: RenderNode[]) => items.map((item, index) => <Fragment key={index}>{render(item)}</Fragment>);
  const link = (url: string, contents: ReactNode, title?: string | null) => {
    const href = safeResponseHref(url);
    return href ? <a href={href} title={title ?? undefined} target={href.startsWith("http") ? "_blank" : undefined}
      rel="noopener noreferrer">{contents}</a> : contents;
  };
  function render(node: RenderNode): ReactNode {
    switch (node.type) {
      case "text": return node.value;
      case "paragraph": return <p>{children(node.children)}</p>;
      case "heading": {
        const Heading = (["h3", "h4", "h5", "h6", "h6", "h6"] as const)[node.depth - 1];
        return <Heading>{children(node.children)}</Heading>;
      }
      case "blockquote": return <blockquote>{children(node.children)}</blockquote>;
      case "strong": return <strong>{children(node.children)}</strong>;
      case "emphasis": return <em>{children(node.children)}</em>;
      case "delete": return <del>{children(node.children)}</del>;
      case "break": return <br />;
      case "thematicBreak": return <hr />;
      case "inlineCode": return <code>{node.value}</code>;
      case "code": return <figure className="min-w-0 rounded-lg border border-border bg-muted">
        <figcaption className="flex items-center justify-between gap-3 border-b border-border px-3 py-1.5 text-xs text-muted-foreground">
          <span className="truncate">{node.lang || "Code"}</span><CopyButton text={node.value} label="code block" compact />
        </figcaption>
        <pre className="overflow-x-auto p-3" tabIndex={0}><code>{node.value}</code></pre>
      </figure>;
      case "link": return link(node.url, children(node.children), node.title);
      case "linkReference": {
        const definition = definitions.get(node.identifier);
        return definition ? link(definition.url, children(node.children), definition.title) : children(node.children);
      }
      case "list": return node.ordered ? <ol start={node.start ?? undefined}>{children(node.children)}</ol> : <ul>{children(node.children)}</ul>;
      case "listItem": return <li>{node.checked != null && <span role="img" aria-label={node.checked ? "Complete" : "Incomplete"}>{node.checked ? "☑ " : "☐ "}</span>}{children(node.children)}</li>;
      case "table": {
        const [header, ...rows] = node.children;
        return <div className="overflow-x-auto rounded-lg border border-border" tabIndex={0} aria-label="Markdown table">
          <table>
            {header && <thead><tr>{header.children.map((cell, index) => <th scope="col" key={index}>{children(cell.children)}</th>)}</tr></thead>}
            <tbody>{children(rows)}</tbody>
          </table>
        </div>;
      }
      case "tableRow": return <tr>{children(node.children)}</tr>;
      case "tableCell": return <td>{children(node.children)}</td>;
      case "image":
      case "imageReference": return node.alt;
      default: return null;
    }
  }
  return <div className="adt-response-markdown min-w-0 break-words">{children(root.children)}</div>;
}

const actionUrl = (runId: string, id: string) => `/api/workflow-runs/${runId}/actions/${id}`;
const outputUrl = (runId: string, section: ResponseSection) => section.contentSource === "display"
  ? `/api/workflow-runs/${runId}/evidence?view=display&activationId=${encodeURIComponent(section.id)}`
  : actionUrl(runId, section.id);

async function loadResponseSection(runId: string, section: ResponseSection) {
  return section.markdown ?? (await conversationRequest<{ markdown: string }>(outputUrl(runId, section))).markdown;
}

export async function completeResponseText(runId: string, sections: ResponseSection[]) {
  const parts: string[] = [];
  for (let start = 0; start < sections.length; start += 4) {
    parts.push(...await Promise.all(sections.slice(start, start + 4).map(section => loadResponseSection(runId, section))));
  }
  return parts.filter(Boolean).join("\n\n");
}

function Recommendations({ value, evidence, quote }: {
  value: z.infer<typeof recommendationsVisualSchema>; evidence: ResolvedEvidence[];
  quote?: (title: string, summary: string) => void;
}) {
  const sources = new Map(evidence.map(item => [item.reference, item]));
  return <div className="space-y-4">
    {value.answer && <Markdown text={value.answer} />}
    {value.recommendations.map((item, index) => <article key={index} className="space-y-3 rounded-lg border border-border p-3 sm:p-4">
      <h4 className="text-base font-semibold break-words">{item.title}</h4>
      <Markdown text={item.summary} />
      <p className="text-sm text-muted-foreground">
        {item.appliesTo} · {item.priority} priority · {item.effort} effort · {item.confidence} confidence
      </p>
      <details className="space-y-2 text-sm">
        <summary className="cursor-pointer font-medium">Reasoning and trade-offs</summary>
        <dl className="space-y-2">
          {([["Problem", item.problem], ["Reasoning", item.reasoning], ["Expected benefit", item.expectedBenefit],
            ["Uncertainty", item.uncertainty], ["Next action", item.nextAction]] as const).map(([label, text]) =>
              <div key={label}><dt className="font-medium">{label}</dt><dd><Markdown text={text} /></dd></div>)}
          {item.assumptions?.length ? <div><dt className="font-medium">Assumptions</dt>
            <dd><ul className="list-disc ps-5">{item.assumptions.map((text, i) => <li key={i}>{text}</li>)}</ul></dd></div> : null}
          {item.risks.length ? <div><dt className="font-medium">Risks</dt>
            <dd><ul className="list-disc ps-5">{item.risks.map((text, i) => <li key={i}>{text}</li>)}</ul></dd></div> : null}
        </dl>
      </details>
      <div className="space-y-1 text-sm">
        <p className="font-medium">Evidence</p>
        {item.evidence.length ? <ul className="space-y-1">
          {[...new Set(item.evidence)].map(reference => {
            const match = sources.get(reference);
            if (match?.status !== "verified") return <li key={reference} className="text-muted-foreground">Unverifiable citation ({reference.slice(0, 12)})</li>;
            const { source, href } = match;
            return <li key={reference} className="break-words">
              {href ? <a className="underline underline-offset-2" href={href}>{source.label}</a> : <span>{source.label}</span>}
              <span className="text-muted-foreground"> · {source.category}{source.revision ? ` · revision ${source.revision.slice(0, 12)}` : ""}
                {source.generation ? ` · generation ${source.generation}` : ""} · <time dateTime={source.observedAt}>{source.observedAt.slice(0, 10)}</time></span>
            </li>;
          })}
        </ul> : <p className="text-muted-foreground">No cited evidence.</p>}
      </div>
      {quote && <button type="button" className={buttonStyles.subtle} onClick={() => quote(item.title, item.summary)}>
        Quote recommendation
      </button>}
    </article>)}
  </div>;
}

export function ResponseActions({ children, label }: { children: ReactNode; label: string }) {
  return <div role="group" aria-label={label} className="adt-response-actions">{children}</div>;
}

function ResponseSectionView({ runId, section, copyLabel, copyAll, preview, references, conversationActions }: {
  runId: string; section: ResponseSection; copyLabel: string | false; copyAll?: () => Promise<string>;
  preview: (id: string) => Promise<void>; references?: ReferenceContext; conversationActions?: ReactNode;
}) {
  const [raw, setRaw] = useState(false);
  const router = useRouter();
  const [pending, setPending] = useState<string>();
  const [error, setError] = useState("");
  const markdown = section.markdown;
  const presentation = section.presentation;
  const structured = !raw && markdown !== undefined && presentation?.mode === "structured"
    ? parseVisual(markdown, presentation.kind) : undefined;

  async function invoke(id: string, review: boolean) {
    if (pending) return;
    setPending(review ? id : "preview");
    setError("");
    try {
      if (review) {
        const result = await conversationRequest<{ id: string }>(actionUrl(runId, id), { method: "POST" });
        router.push(`/advisor/knowledge?proposal=${encodeURIComponent(result.id)}`);
      } else {
        await preview(id);
      }
    } catch (failure) {
      setError(apiErrorMessage(failure, "The response action is unavailable."));
    } finally {
      setPending(undefined);
    }
  }

  return <div id={`section-${runId}-${section.id}`} className={section.label ? "mt-4 min-w-0 rounded-lg border border-border p-3 sm:p-4" : "min-w-0"}>
    {section.label && <h3 className="mb-2 text-sm font-semibold">{section.label}</h3>}
    {structured ? structured.visual ? (structured.visual.kind === "recommendations"
      ? <Recommendations value={structured.visual} evidence={section.evidence ?? []}
          quote={references ? (title, summary) => {
            const passage = [JSON.stringify(summary).slice(1, -1), JSON.stringify(title).slice(1, -1)]
              .find(text => markdown?.includes(text) && new TextEncoder().encode(text).length <= 4096);
            if (passage) referenceQuote(references, section.id, "display", title, passage);
            else setError("This recommendation is available through the response passage quote control.");
          } : undefined} />
      : <WorkflowVisual value={structured.visual} />) :
      <p role="status" className="text-sm text-muted-foreground">{structured.diagnostic} Use the raw view to inspect the source.</p>
      : markdown !== undefined && (raw || presentation?.mode === "plain" || presentation?.mode === "writing" && presentation.format === "plain"
      ? <pre className="min-w-0 overflow-auto whitespace-pre-wrap wrap-anywhere rounded-lg bg-muted p-3 text-sm">{markdown}</pre>
      : markdown ? <Markdown text={markdown} /> : <p className="text-sm text-muted-foreground">The Workflow returned no text.</p>)}
    {markdown === undefined && section.preview !== undefined && <div className="space-y-2">
      <p className="text-xs text-muted-foreground">Excerpt</p>
      {raw || presentation?.mode === "plain" || presentation?.mode === "structured"
        ? <pre className="whitespace-pre-wrap wrap-anywhere text-sm">{section.preview}</pre> : <Markdown text={section.preview} />}
      <button type="button" className={buttonStyles.secondary} disabled={Boolean(pending)}
        onClick={() => void invoke(section.id, false)}>{pending ? "Loading…" : "View full output"}</button>
    </div>}
    {section.writingBlockId && <WritingBlockView id={section.writingBlockId} raw={raw} render={text => <Markdown text={text} />}
      onQuote={references ? (revision, quote) => references.add({
        reference: { kind: "writing", id: section.writingBlockId!, revision: revision.revision, quote }, label: revision.title,
      }) : undefined} />}
    {section.actions?.length ? <div className="mt-3 flex flex-wrap items-center gap-2">
      {markdown === undefined && section.actions[0].kind === "knowledge-proposal" && <button type="button" className={buttonStyles.secondary} disabled={Boolean(pending)}
        onClick={() => void invoke(section.actions![0].id, false)}>{pending === "preview" ? "Loading output…" : "View output"}</button>}
      {section.actions.map(action => action.kind === "knowledge-proposal" ? <button key={action.id} type="button"
        className={buttonStyles.secondary} disabled={Boolean(pending)} onClick={() => void invoke(action.id, true)}>
        <BookOpen className="size-4" aria-hidden="true" />{pending === action.id ? "Opening proposal…" : "Review & save to knowledge"}
      </button> : <a key={action.id} className={buttonStyles.secondary} href={`/advisor/improvements?proposal=${action.id}`}>
        Review {action.label}
      </a>)}
    </div> : null}
    {error && <p className="mt-2 text-sm text-destructive" role="alert">{error}</p>}
    <ResponseActions label={section.label ? `Actions for ${section.label}` : "Response actions"}>
      {copyAll ? <CopyButton text={copyAll} label="all Workflow outputs" showLabel compact />
        : copyLabel && markdown !== "" && <CopyButton text={markdown ?? (() => loadResponseSection(runId, section))} label={copyLabel} compact />}
      <button type="button" className={buttonStyles.subtle} aria-pressed={raw} onClick={() => setRaw(value => !value)}>
        {raw ? <FileText aria-hidden="true" className="size-4" /> : <FileCode2 aria-hidden="true" className="size-4" />}
        {raw ? "Show rendered" : "Show raw Markdown"}
      </button>
      {references && <QuotePassage dialog label="response passage" getText={() => loadResponseSection(runId, section)}
        onQuote={quote => referenceQuote(references, section.id, section.contentSource === "display" ? "display" : "assistant",
          section.label ?? "Assistant response", quote)} />}
      {conversationActions}
    </ResponseActions>
  </div>;
}

export function WorkflowResponse({ runId, sections, copyLabel = "complete response", references, conversationActions, copyAll, afterSections }: {
  runId: string; sections: ResponseSection[]; copyLabel?: string | false; references?: ReferenceContext;
  conversationActions?: ReactNode; copyAll?: () => Promise<string>; afterSections?: ReactNode;
}) {
  const [previews, setPreviews] = useState(() => new Map<string, Pick<ResponseSection, "markdown" | "evidence">>());
  const visible = sections.map(section => section.markdown === undefined ? { ...section, ...previews.get(section.id) } : section);
  async function preview(id: string) {
    const section = sections.find(section => section.id === id);
    if (!section) throw new Error("This output is unavailable.");
    const content = section.markdown !== undefined ? { markdown: section.markdown } :
      await conversationRequest<Pick<ResponseSection, "markdown" | "evidence">>(outputUrl(runId, section));
    setPreviews(previous => new Map(previous).set(id, content));
  }
  if (!visible.length) return <>
    {afterSections}
    {conversationActions && <ResponseActions label="Conversation actions">{conversationActions}</ResponseActions>}
  </>;
  const single = visible.length === 1;
  const groupActions = !single || Boolean(afterSections);
  return <div className="min-w-0">
    {visible.map(section => <ResponseSectionView key={section.id} runId={runId} section={section}
      copyLabel={single ? !groupActions && copyLabel : "section"} copyAll={groupActions ? undefined : copyAll}
      preview={preview} references={references} conversationActions={groupActions ? undefined : conversationActions} />)}
    {afterSections}
    {groupActions && (copyLabel || conversationActions) && <ResponseActions label="Workflow output actions">
      {copyLabel && <CopyButton text={copyAll ?? (() => completeResponseText(runId, visible))} label={copyLabel} showLabel compact />}
      {conversationActions}
    </ResponseActions>}
  </div>;
}

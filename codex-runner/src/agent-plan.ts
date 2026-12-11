import { createHash } from "node:crypto";

type Item = {id:string; title:string; status:"pending"|"in_progress"|"completed"};
export type CodexPlan = { revision: number; items: Item[] };

export function parseCodexPlan(value: unknown): CodexPlan | undefined {
  if (!value || typeof value !== "object") return;
  const plan = value as CodexPlan;
  if (!Number.isInteger(plan.revision) || plan.revision < 1 || plan.revision > 24 ||
    !Array.isArray(plan.items) || !plan.items.length || plan.items.length > 16) return;
  if (plan.items.some(item => !item || typeof item.id !== "string" || !/^[a-f0-9]{32}$/.test(item.id) ||
    typeof item.title !== "string" || !item.title.trim() || item.title.length > 300 ||
    !["pending","in_progress","completed"].includes(item.status))) return;
  if (new Set(plan.items.map(item => item.id)).size !== plan.items.length) return;
  return {revision:plan.revision,items:plan.items.map(({id,title,status})=>({id,title,status}))};
}

/** Only the supported turn/plan/updated checklist is carried across the Executor boundary. */
export function normalizeCodexPlan(value: unknown, previous?: CodexPlan): CodexPlan | undefined {
  if (!Array.isArray(value) || !value.length || value.length > 16 || (previous?.revision ?? 0) >= 24) return;
  const occurrences = new Map<string,number>();
  const items: Item[] = [];
  for (const step of value) {
    if (!step || typeof step.step !== "string" || !["pending","inProgress","completed"].includes(step.status)) return;
    const title = step.step.trim().slice(0,300)
      .replace(/Bearer\s+[^\s]+/gi,"Bearer [redacted]").replace(/\bsk-[A-Za-z0-9_-]{12,}/g,"[redacted]");
    if (!title) return;
    const occurrence = (occurrences.get(title) ?? 0) + 1;
    occurrences.set(title,occurrence);
    const id = createHash("sha256").update(JSON.stringify([title,occurrence])).digest("hex").slice(0,32);
    items.push({id,title,status:step.status === "inProgress" ? "in_progress" : step.status});
  }
  if (JSON.stringify(items) === JSON.stringify(previous?.items)) return;
  return {revision:(previous?.revision ?? 0)+1,items};
}

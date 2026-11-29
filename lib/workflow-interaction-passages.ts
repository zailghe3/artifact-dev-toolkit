import type { ReferencePart } from "../adt-runtime/src/conversation-reference-contract.ts";
import { formAnswerText } from "../adt-runtime/src/workflow-form-contract.ts";
import { decisionOptionValue, recordedApprovalOutcomeLabels } from "../adt-runtime/src/workflow-interaction-contract.ts";
import type { WorkflowInteractionView } from "./workflow-interactions.ts";

/** Browser and Runtime use the same public projection of the persisted interaction. */
export function workflowInteractionPassages({ request, response }: Pick<WorkflowInteractionView, "request" | "response">) {
  const passages: Array<{ part: ReferencePart; itemId?: string; label: string; text: string }> = [];
  function add(part: ReferencePart, label: string, text?: string, itemId?: string) {
    if (text?.trim()) passages.push({ part, itemId, label, text });
  }
  add("question", "Workflow question", request.question);
  if (request.kind === "form" || request.kind === "input") add("explanation", "Workflow explanation", request.message);
  if (request.kind === "input" && request.showContext) add("reviewed", "Displayed Workflow context", request.sourceContext);
  if (request.kind === "approval") add("reviewed", "Reviewed content", request.reviewed);
  if (request.kind === "edit") add("reviewed", "Original content", request.original);
  if (request.kind === "decision") {
    for (const option of request.options) {
      const { id, title, description } = option;
      const label = `${title}${response?.kind === "decision" && response.optionId === id ? " (selected)" : ""}`;
      add("decision-title", `Option title · ${label}`, title, id);
      if (description !== title) add("decision-description", `Option description · ${label}`, description, id);
      const value = decisionOptionValue(option);
      if (value !== title) add("decision-value", `Option value · ${label}`, value, id);
    }
  }
  if (request.kind === "form") {
    for (const field of request.fields) {
      add("form-field-label", `Field label · ${field.label}`, field.label, field.id);
      add("form-field-description", `Field description · ${field.label}`, field.description, field.id);
      if (response?.kind === "form" && Object.hasOwn(response.values, field.id))
        add("form-answer", `Recorded answer · ${field.label}`, formAnswerText(field, response.values[field.id]), field.id);
    }
  }
  if (response?.kind === "input" || response?.kind === "edit")
    add("answer", response.kind === "edit" ? "Confirmed text" : "Human answer", response.text);
  if (response?.kind === "decision") add("guidance", "Human guidance", response.guidance);
  if (response?.kind === "approval") {
    add("outcome", "Recorded outcome", recordedApprovalOutcomeLabels[response.outcome]);
    add("guidance", "Human feedback", response.feedback);
  }
  return passages;
}

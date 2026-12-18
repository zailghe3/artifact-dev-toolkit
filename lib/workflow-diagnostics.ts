import type { z } from "zod";

export type WorkflowDiagnostic = {
  code: string;
  severity: "error";
  stage: "transfer" | "definition" | "layout" | "references" | "policy";
  path: (string | number)[];
  message: string;
  suggestion?: string;
  nodeId?: string;
  edgeId?: string;
  referencedNodeId?: string;
  referencedId?: string;
};
export const MAX_WORKFLOW_DIAGNOSTICS = 20;

// Record keys (including JSON Schema properties) and Zod messages can contain user text.
const fields = new Set(`format version definition layout schemaVersion id name description status executionPolicy
 knowledgeQuery runInputTemplate exposableAsBlock limits maxStepExecutions nodes edges blockType blockVersion
 config agentId workflowId source target sourcePort targetPort context includeNodeOutputs includeFiles
 includeRunInput publishOutput sourceNodeId conversation toolRestrictions skillRestrictions delegationRestrictions
 allowlist requireApproval responseVisibility executionOverrides output schema mode properties required type
 operator value caseSensitive expression inputSource errorRoute evaluatorVersion options routing questionSource
 message title body draft presentation kind positions viewport edgeWaypoints x y zoom`.split(/\s+/));
const identifier = (value: unknown) => typeof value === "string" && value.length <= 80 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) ? value : undefined;
const messages: Record<string, string> = {
  invalid_value: "Choose a supported value.",
  invalid_format: "Check the field format. IDs use lowercase letters and digits separated by single hyphens.",
  unrecognized_keys: "Remove fields outside the supported schema for this version.",
  invalid_key: "Use a valid block or edge ID as the layout key.",
  invalid_union: "Choose one supported configuration and supply its required fields.",
};

export function safeFieldIssue(issue: z.core.$ZodIssue) {
  if (issue.code === "too_big") return `The maximum permitted ${issue.origin === "number" ? "value" : "size"} is ${issue.maximum}.`;
  if (issue.code === "too_small") return `The minimum required ${issue.origin === "number" ? "value" : "size"} is ${issue.minimum}.`;
  if (issue.code === "invalid_type") return `Provide a required value of type ${issue.expected}.`;
  return messages[issue.code] ?? "Check the field against the registered configuration.";
}

export function workflowDiagnostics(issues: readonly z.core.$ZodIssue[], definition?: unknown): WorkflowDiagnostic[] {
  const graph = definition as {nodes?: {id?:unknown}[]; edges?: {id?:unknown}[]} | undefined;
  return issues.slice(0, MAX_WORKFLOW_DIAGNOSTICS).map(issue => {
    const path = issue.path.filter((key): key is string | number =>
      typeof key === "number" || typeof key === "string" && fields.has(key)).slice(0, 12);
    const [stage, section, index] = path;
    const params = issue.code === "custom" ? issue.params : undefined;
    const nodeId = identifier(params?.nodeId ?? (section === "nodes" && typeof index === "number" ? graph?.nodes?.[index]?.id : undefined));
    const edgeId = identifier(params?.edgeId ?? (section === "edges" && typeof index === "number" ? graph?.edges?.[index]?.id : undefined));
    const referencedNodeId = identifier(params?.referencedNodeId);
    const version = section === "schemaVersion" && issue.code === "invalid_value";
    return {
      stage: stage === "definition" || stage === "layout" ? stage : "transfer",
      severity: "error", path,
      code: params?.diagnosticCode ?? (version ? `unsupported_${stage}_version` : `workflow_${issue.code}`),
      message: params?.diagnosticCode ? issue.message : version ?
        `Use ${stage} schemaVersion ${stage === "definition" ? 2 : 1}.` : safeFieldIssue(issue),
      ...(nodeId && {nodeId}), ...(edgeId && {edgeId}), ...(referencedNodeId && {referencedNodeId}),
      ...(params?.suggestion && {suggestion: params.suggestion}),
    };
  });
}

export function describeDiagnostic(d: WorkflowDiagnostic) {
  const location = [d.nodeId && `Block ${d.nodeId}`, d.edgeId && `Edge ${d.edgeId}`,
    d.referencedNodeId && `referenced block ${d.referencedNodeId}`, d.path.join(".")].filter(Boolean).join(" · ");
  return [location, d.message, d.suggestion].filter(Boolean).join(" — ");
}

/** Project journal evidence without returning candidate text, free-form messages or arbitrary result keys. */
export function validationEvidence(result: Record<string,unknown>) {
  const {candidateDigest,valid,validation,diagnostics} = result;
  if (typeof candidateDigest !== "string" || !/^[a-f0-9]{64}$/.test(candidateDigest) ||
      typeof valid !== "boolean" || !validation || typeof validation !== "object" || !Array.isArray(diagnostics)) return;
  const stages = ["transfer","definition","layout","references","policy"];
  const statuses = ["passed","failed","not-evaluated","unavailable","absent"];
  const entries = Object.entries(validation).filter(([key,value])=>stages.includes(key) && statuses.includes(value));
  if(entries.length!==stages.length)return;
  const codes = diagnostics.slice(0,MAX_WORKFLOW_DIAGNOSTICS).flatMap(item =>
    typeof item?.code === "string" && /^[a-z0-9_]{1,80}$/.test(item.code) ? [item.code] : []);
  return {candidateDigest,valid,validation:Object.fromEntries(entries),codes};
}

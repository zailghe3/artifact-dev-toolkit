import type { ConversationCursor, ConversationFork, ConversationHead, ConversationPreferences, ConversationTarget } from "../adt-runtime/src/conversation-contract.ts";
import type { RunStatus } from "./workflow-storage.ts";
import type { DisplayPresentation } from "../adt-runtime/src/workflow-presentation-contract.ts";
import type { RunContentPage } from "./workflow-run-content.ts";

export type ConversationSummary = {
  id: string;
  title: string;
  target: ConversationTarget;
  createdAt: string;
  updatedAt: string;
  preferences?: ConversationPreferences;
  status?: RunStatus;
  canDelete?: boolean;
  match?: { turnId?: string; sectionId?: string; kind: string; excerpt: string };
};

export type ConversationList = { items: ConversationSummary[]; next: ConversationCursor | null };

export type ResponseAction = { kind: "knowledge-proposal"; id: string } | import("./workflow-proposals.ts").ProposalAction;
export type ResponseSection = {
  id: string;
  label?: string;
  markdown?: string;
  preview?: string;
  contentSource?: "display";
  terminal?: boolean;
  sequence?: number;
  presentation?: DisplayPresentation;
  writingBlockId?: string;
  evidence?: import("../adt-runtime/src/evidence-contract.ts").ResolvedEvidence[];
  actions?: ResponseAction[];
};

export type ConversationTurn = {
  agentOrchestration?: true;
  deliverables?: import("../adt-runtime/src/file-contract.ts").GeneratedFile[];
  collectionFailed?: true;
  files?: import("./file-execution.ts").AdmittedFile[];
  id: string;
  ordinal: number;
  message: string;
  runId: string;
  status: RunStatus;
  generation: number;
  createdAt: string;
  targetName: string;
  definitionChanged: boolean;
  summaryUsed: boolean;
  summaryLimited?: boolean;
  omittedHistory: number;
  references?: import("./conversation-context.ts").ReferenceMetadata[];
  requestedExactTurnIds?: string[];
  historicalContextIncomplete?: boolean;
  omittedReferences?: number;
  failureMessage?: string;
  failureDiagnostic?: import("./workflow-operation-diagnostics.ts").WorkflowOperationDiagnostic;
  agentFailure?: import("./workflow-agent-diagnostics.ts").AgentFailureEvidence;
  externalUrl?: string;
  inherited?: boolean;
  settings?: import("../adt-runtime/src/conversation-execution-contract.ts").ExecutionOverride[];
  sections: ResponseSection[];
  content?: RunContentPage;
};

export type ConversationDetail = {
  conversation: ConversationSummary;
  turns: ConversationTurn[];
  earlier: number | null;
  head: ConversationHead | null;
  lineage?: ConversationFork & { sourceAvailable: boolean };
  alternatives?: Array<{ id: string; title: string; sourceTurnId: string; mode: ConversationFork["mode"] }>;
  retryEligible: boolean;
  approval?: { requestId: string; message: string; reviewText: string };
  awaitingToolReview: boolean;
};

export type ConversationLaunch = { conversationId: string; turnId: string; runId: string; replay: boolean };
export type ConversationPreparation = ConversationLaunch | { historicalGitReferences: import("../adt-runtime/src/conversation-reference-contract.ts").GitReference[] } | null;
export type ConversationTargetOption = ConversationTarget & { name: string; starter?: string };

export const isTerminalTurn = (status: RunStatus) =>
  status === "succeeded" || status === "failed" || status === "cancelled" || status === "rejected";

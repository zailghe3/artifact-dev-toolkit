import type {ExecutionFailureEvidence} from "../adt-runtime/src/provider-execution.ts";
import type {WorkflowOperationDiagnostic} from "./workflow-operation-diagnostics.ts";
import type { ConnectionDescriptor, ResolvedConnection } from "./workflow-connections.ts";
import type {RunRepositoryContext} from "./workflow-storage.ts";
import type {ManagedCodeRepositoryContext} from "./managed-code-repository.ts";
import type {AgentDefinitionV1} from "./workflow-definitions.ts";
import { z } from "zod";
import {openAIMaxOutputTokens,openAIReasoningEfforts,openAIVerbosities} from "../adt-runtime/src/openai-model-policy.ts";
import type {ProviderTransportReason} from "./safe-transport-exception.ts";
export type {ProviderTransportReason} from "./safe-transport-exception.ts";

export const failureCategories = ["configuration_invalid", "security_denied", "security_timeout", "security_unavailable", "connection_unavailable", "model_unavailable", "provider_api_unsupported", "tool_proposals_unsupported", "unsupported_model_option", "authentication_failed", "permission_denied", "provider_rejected", "provider_start_ambiguous", "provider_publish_ambiguous", "rate_limited", "provider_unavailable", "provider_timeout", "malformed_response", "structured_output_invalid_json", "structured_output_schema_mismatch", "structured_output_limit", "condition_evaluation_failed", "output_too_large", "cancelled", "conversation_unavailable", "internal_error"] as const;
export type FailureCategory = typeof failureCategories[number];
export type AuthorizedRuntimeSecurity={provider:"adrian";profileId:string;endpointUrl:string;decisionTimeoutMs:number;credential:string};
export type AuthorizedMcpTool={alias:string;serverId:string;server:{url:string;transport:"streamable-http"};tool:{name:string;description?:string;inputSchema:Record<string,unknown>};credential?:string};
export type AdapterInvocation = {outputSchema?:import("../adt-runtime/src/workflow-structured-data.ts").OutputSchema; runId: string; stepId: string; iteration: number; attempt: number; providerPollCount: number; idempotencyKey: string; agentName: string; masterPrompt: string; inputText: string; images?: import("../adt-runtime/src/file-contract.ts").ProviderImage[]; tools?: AgentDefinitionV1["tools"]; authorizedMcpTools?:AuthorizedMcpTool[]; runtimeSecurity?:AuthorizedRuntimeSecurity; repositoryContext?:RunRepositoryContext; managedCodeRepositoryContext?:ManagedCodeRepositoryContext; connection: ResolvedConnection; providerOptions?: unknown; conversationRef?:string; codexIntegration?:import("./workflow-codex-integration.ts").WorkflowCodexIntegration };
export type ProviderRuntimeErrorName="TypeError"|"AbortError"|"Error";
export type ProviderTransportDiagnostics={clientRequestId:string;requestId?:string;httpStatus?:number;elapsedMs:number;processingMs?:number;outcome:"response_received"|"timeout"|"network_error";reason?:ProviderTransportReason;runtimeErrorName?:ProviderRuntimeErrorName};
export type AdapterResult = ({ state: "pending"; taskId: string; pollAfterMs?: number; providerState?:string; outputText?:string; taskUrl?:string } | { state: "completed"; outputText: string; externalUrl?: string; taskUrl?:string })&{transportDiagnostics?:ProviderTransportDiagnostics};
export type AdapterCancellationState="cancelled"|"cancellation_pending"|"already_terminal"|"unsupported";
export type AdapterCancellation=AdapterCancellationState|{state:AdapterCancellationState;diagnostic:WorkflowOperationDiagnostic};
export type ConnectionTestResult = {ok:true;outputText:string}|{ok:false;category:FailureCategory;safeMessage:string;executionEvidence?:ExecutionFailureEvidence};
export interface AgentProviderAdapter {
  readonly kind: string;
  validateConnection(descriptor: ConnectionDescriptor): Promise<{ ok: true } | { ok: false; safeMessage: string }>;
  start(invocation: AdapterInvocation): Promise<AdapterResult>;
  check(taskId: string, invocation: AdapterInvocation): Promise<{ state: "pending"; pollAfterMs?: number; providerState?:string; outputText?:string; taskUrl?:string; diagnostic?: WorkflowOperationDiagnostic } | { state: "completed"; outputText: string; externalUrl?: string; taskUrl?:string } | { state: "failed"; category: FailureCategory; retryable: boolean; safeMessage: string; diagnostic?: WorkflowOperationDiagnostic }>;
  cancel?(taskId: string, invocation: AdapterInvocation): Promise<AdapterCancellation>;
  testConnection?(connection:ResolvedConnection):Promise<ConnectionTestResult>;
}

export const deterministicOptionsSchema=z.object({mode:z.enum(["immediate","pending","transient_failure","terminal_failure","oversized"]).optional(),pendingChecks:z.number().int().min(0).max(20).optional(),cancellation:z.enum(["supported","unsupported"]).optional()}).strict();
export const openAIResponsesOptionsSchema=z.object({reasoningEffort:z.enum(openAIReasoningEfforts).optional(),verbosity:z.enum(openAIVerbosities).optional(),maxOutputTokens:z.number().int().positive().max(openAIMaxOutputTokens).optional()}).strict();
export const ANTHROPIC_MAX_OUTPUT_TOKENS_DEFAULT=4096,ANTHROPIC_MAX_OUTPUT_TOKENS_MAX=32768;
export const anthropicMessagesOptionsSchema=z.object({maxOutputTokens:z.number().int().min(1).max(ANTHROPIC_MAX_OUTPUT_TOKENS_MAX).optional()}).strict();
const validIanaTimeZone=(value:string)=>{try{new Intl.DateTimeFormat("en-US",{timeZone:value}).format();return true}catch{return false}};
export const workIqRestOptionsSchema=z.object({timeZone:z.string().min(1).max(255).refine(validIanaTimeZone,"Invalid IANA time zone."),webGroundingEnabled:z.boolean().optional()}).strict();
export const ollamaChatOptionsSchema=z.object({maxOutputTokens:z.number().int().min(1).max(32768).default(4096),executionTimeoutSeconds:z.number().int().min(5).max(900).default(300)}).strict();
export const AGENT_EXECUTION_TIMEOUT_DEFAULT_SECONDS=30,AGENT_EXECUTION_TIMEOUT_MIN_SECONDS=5,AGENT_EXECUTION_TIMEOUT_MAX_SECONDS=120;
export const openAIAgentsOptionsSchema=openAIResponsesOptionsSchema.extend({executionTimeoutSeconds:z.number().int().min(AGENT_EXECUTION_TIMEOUT_MIN_SECONDS).max(AGENT_EXECUTION_TIMEOUT_MAX_SECONDS).optional()});
export function agentExecutionTimeoutSeconds(options:unknown){return openAIAgentsOptionsSchema.parse(options??{}).executionTimeoutSeconds??AGENT_EXECUTION_TIMEOUT_DEFAULT_SECONDS}
export const codexRunnerOptionsSchema=z.object({environmentKey:z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80),model:z.string().min(1).max(120).optional(),reasoningEffort:z.string().min(1).max(40).optional(),managedGit:z.boolean().optional(),collectDeliverables:z.boolean().optional(),continueFrom:z.object({runId:z.string().uuid(),publishNodeId:z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80)}).strict().optional()}).strict().superRefine((value,context)=>{if(value.continueFrom&&value.collectDeliverables)context.addIssue({code:"custom",message:"Deliverable collection requires a fresh Codex execution."});if(value.continueFrom&&!value.managedGit)context.addIssue({code:"custom",message:"Continuation requires managed Git."})});
export type CodexRunnerOptions=z.infer<typeof codexRunnerOptionsSchema>;
export const codexCloudOptionsSchema=z.object({environmentKey:z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80)}).strict();
export type OpenAIResponsesOptions=z.infer<typeof openAIResponsesOptionsSchema>;
export type DeterministicOptions = z.infer<typeof deterministicOptionsSchema>;
export function validateAdapterOptions(adapter:string,options:unknown){if(adapter==="deterministic-test")return deterministicOptionsSchema.parse(options??{});if(adapter==="openai-responses")return openAIResponsesOptionsSchema.parse(options??{});if(adapter==="openai-agents")return openAIAgentsOptionsSchema.parse(options??{});if(adapter==="ollama-chat"||adapter==="ollama-browser")return ollamaChatOptionsSchema.parse(options??{});if(adapter==="anthropic-messages")return anthropicMessagesOptionsSchema.parse(options??{});if(adapter==="work-iq-rest")return workIqRestOptionsSchema.parse(options??{});if(adapter==="codex-runner")return codexRunnerOptionsSchema.parse(options);if(adapter==="codex-cloud")return codexCloudOptionsSchema.parse(options);throw new Error("unsupported_adapter");}
export class DeterministicTestAdapter implements AgentProviderAdapter {
  readonly kind = "deterministic-test";
  readonly starts = new Map<string, number>();
  async validateConnection(descriptor: ConnectionDescriptor) { return descriptor.enabled ? { ok: true as const } : { ok: false as const, safeMessage: "The deterministic test connection is disabled." }; }
  private output(invocation: AdapterInvocation, oversized = false) { const value = `Agent: ${invocation.agentName}\nInput:\n${invocation.inputText}`; return oversized ? value.padEnd(262145, "x") : value; }
  async start(invocation: AdapterInvocation): Promise<AdapterResult> {
    this.starts.set(invocation.idempotencyKey, (this.starts.get(invocation.idempotencyKey) ?? 0) + 1);
    const options = deterministicOptionsSchema.parse(invocation.providerOptions??{});
    if (options.mode === "pending" || options.mode === "transient_failure" || options.mode === "terminal_failure") return { state: "pending", taskId: `det-${invocation.idempotencyKey}`, pollAfterMs: 10 };
    return { state: "completed", outputText: this.output(invocation, options.mode === "oversized") };
  }
  async check(taskId: string, invocation: AdapterInvocation) {
    void taskId;
    const options = deterministicOptionsSchema.parse(invocation.providerOptions??{});
    if (options.mode === "terminal_failure") return { state: "failed" as const, category: "provider_rejected" as const, retryable: false, safeMessage: "Deterministic terminal failure." };
    if (options.mode === "transient_failure" && invocation.attempt < 3) return { state: "failed" as const, category: "provider_unavailable" as const, retryable: true, safeMessage: "Deterministic transient failure." };
    if (invocation.providerPollCount <= (options.pendingChecks ?? 0)) return { state: "pending" as const, pollAfterMs: 10 };
    return { state: "completed" as const, outputText: this.output(invocation) };
  }
  async cancel(_taskId: string, invocation: AdapterInvocation) { return ((invocation.providerOptions as DeterministicOptions | undefined)?.cancellation === "unsupported" ? "unsupported" : "cancelled") as "unsupported" | "cancelled"; }
}

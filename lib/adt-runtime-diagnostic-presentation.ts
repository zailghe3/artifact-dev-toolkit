import {z} from "zod";
import {executionFailureEvidenceSchema,type ExecutionFailureEvidence} from "../adt-runtime/src/provider-execution.ts";
import {failureCauseLabel} from "./failure-cause-label.ts";

export const adtRuntimeDiagnosticPresentationSchema=z.object({
 configured:z.boolean(),reachable:z.boolean(),authenticationAccepted:z.boolean().nullable(),
 protocolCompatible:z.boolean(),capabilityAvailable:z.boolean(),
 graphCapabilityAvailable:z.boolean().optional(),adrianSecurityCapabilityAvailable:z.boolean().optional(),
 adrianSecurityTestCapabilityAvailable:z.boolean().optional(),wrappingKeyMatches:z.boolean().optional(),
 runtimeFreshness:z.enum(["current","superseded","unknown"]).optional(),runtimeRevision:z.string().max(128).optional(),
 runtimeReleaseRevision:z.number().int().min(1).max(1_000_000).optional(),
 expectedRuntimeReleaseRevision:z.number().int().min(1).max(1_000_000).optional(),
 httpStatus:z.number().int().min(100).max(599).optional(),elapsedMs:z.number().int().min(0).max(3_600_000).optional(),
 readinessFailure:executionFailureEvidenceSchema.optional(),
 readinessRequestId:z.string().regex(/^[A-Za-z0-9_-]{32}$/).optional(),
});

export type ADTRuntimeDiagnosticPresentation={configured?:boolean;reachable?:boolean;authenticationAccepted?:boolean|null;protocolCompatible?:boolean;capabilityAvailable?:boolean;graphCapabilityAvailable?:boolean;adrianSecurityCapabilityAvailable?:boolean;adrianSecurityTestCapabilityAvailable?:boolean;wrappingKeyMatches?:boolean;runtimeFreshness?:"current"|"superseded"|"unknown";runtimeRevision?:string;runtimeReleaseRevision?:number;expectedRuntimeReleaseRevision?:number;httpStatus?:number;elapsedMs?:number;readinessFailure?:ExecutionFailureEvidence;readinessRequestId?: string};
const yesNo=(value:boolean|undefined)=>value?"yes":"no",accepted=(value:boolean|null|undefined)=>value===true?"yes":value===false?"no":"unknown";
export function adtRuntimeDiagnosticMessage(value:ADTRuntimeDiagnosticPresentation){const fields=[`configured ${yesNo(value.configured)}`,`reachable ${yesNo(value.reachable)}`,`authentication ${accepted(value.authenticationAccepted)}`,`protocol ${yesNo(value.protocolCompatible)}`,`openai-agents capability ${yesNo(value.capabilityAvailable)}`,`langgraph capability ${yesNo(value.graphCapabilityAvailable)}`,`Adrian enforcement ${yesNo(value.adrianSecurityCapabilityAvailable)}`,`Adrian profile test ${yesNo(value.adrianSecurityTestCapabilityAvailable)}`,`wrapping key ${yesNo(value.wrappingKeyMatches)}`];fields.push(value.runtimeFreshness==="current"?"Runtime current":value.runtimeFreshness==="superseded"?"Runtime update required":"Runtime freshness not verified");if(value.runtimeRevision)fields.push(`build ${value.runtimeRevision.slice(0,128)}`);if(Number.isInteger(value.runtimeReleaseRevision))fields.push(`release ${value.runtimeReleaseRevision}`);if(Number.isInteger(value.expectedRuntimeReleaseRevision))fields.push(`expected release ${value.expectedRuntimeReleaseRevision}`);if(Number.isInteger(value.httpStatus))fields.push(`HTTP ${value.httpStatus}`);if(Number.isFinite(value.elapsedMs))fields.push(`${Math.max(0,Math.min(60000,value.elapsedMs!))} ms`);if(value.readinessFailure)fields.push(failureCauseLabel(value.readinessFailure.cause));if(value.readinessRequestId)fields.push(`Reference ${value.readinessRequestId}`);return `ADT Runtime · ${fields.join(" · ")}.`}

"use client";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { buttonStyles } from "./Ui";
import { PendingButtonContent } from "./PendingButtonContent";
import { DiagnosticStatusBadge } from "./DiagnosticStatusBadge";
import { diagnosticEvidence, diagnosticValidationCodes } from "@/lib/diagnostic-reports";
import { useDiagnosticEvidence } from "./DiagnosticCopyActions";
import { DiagnosticDetails, DiagnosticResult, DiagnosticFields } from "./DiagnosticSection";
import { diagnosticApiFailure } from "./useDiagnosticRequest";
import { operationalContributors, operationalOverall, withArtifactValidation, type DiagnosticDomain } from "@/lib/operational-diagnostics";
import type { RepositoryDiagnostics } from "@/lib/repository-diagnostics";
import { apiErrorMessage, apiRequest } from "@/lib/api-request";
import { failureCauseLabel } from "@/lib/failure-cause-label";
import { executionFailureEvidenceSchema } from "../adt-runtime/src/provider-execution.ts";
import { ARTIFACT_VALIDATION_TIMEOUT_MS, GitHubRequestTimeoutError, withGitHubDeadline } from "@/lib/github-request";

type Validation = RepositoryDiagnostics["validation"];
const ValidationContext = createContext<{
  validation?: Validation;
  setValidation: (value?: Validation) => void;
  pending: boolean;
  setPending: (pending: boolean) => void;
} | null>(null);
const validationSchema = z.object({state:z.enum(["valid","invalid","unavailable"]),revision:z.string().optional(),validCount:z.number().int().nonnegative().optional(),invalidCount:z.number().int().nonnegative().optional(),errors:z.array(z.object({path:z.string(),code:z.string(),message:z.string()})).max(50).optional(),omittedErrorCount:z.number().int().nonnegative().optional(),executionDiagnostic:executionFailureEvidenceSchema.optional()});
export function ArtifactValidationProvider({ initial, children }: { initial?: Validation; children: React.ReactNode }) {
  const [validation, setValidation] = useState(initial);
  const [pending, setPending] = useState(false);
  return <ValidationContext.Provider value={{ validation, setValidation, pending, setPending }}>{children}</ValidationContext.Provider>;
}

export function useArtifactValidationPending() {
  return useContext(ValidationContext)?.pending ?? false;
}

export function useArtifactValidationDomains(domains: DiagnosticDomain[], revision?: string) {
  const validation = useContext(ValidationContext)?.validation;
  return validation && (!validation.revision || validation.revision === revision) ? withArtifactValidation(domains, validation) : domains;
}
export function ArtifactDomainStatus({domain}:{domain:DiagnosticDomain}) {
  const observed=useArtifactValidationDomains([domain])[0];
  return <DiagnosticStatusBadge presentation={observed.state === "healthy" ? {label:"Healthy",tone:"positive"} : observed.state === "failed" ? {label:"Needs attention",tone:"negative"} : observed.state === "not-configured" ? {label:"Not configured",tone:"neutral"} : observed.state === "pending" ? {label:"Refresh result pending",tone:"neutral"} : {label:"Degraded",tone:"warning"}} />;
}
export function OperationalHealthSummary({domains}:{domains:DiagnosticDomain[]}) {
  const observed=useArtifactValidationDomains(domains), overall=operationalOverall(observed), contributors=operationalContributors(observed);
  return <><div className="flex flex-wrap items-center gap-2"><h2 id="overall-heading" className="text-xl font-black">Overall health</h2><DiagnosticStatusBadge presentation={overall.status}/></div><p className="mt-2 text-sm">{overall.status.description}</p>{contributors.contributors.length ? <div className="mt-4"><h3 className="font-bold">Needs attention</h3><ul className="mt-1 list-disc space-y-1 pl-5 text-sm">{contributors.contributors.map(item=><li key={item.id}><a className="underline underline-offset-2" href={item.href}>{item.message}</a></li>)}</ul>{contributors.omittedCount ? <p className="mt-2 text-sm">And {contributors.omittedCount} more diagnostic checks.</p>:null}</div>:null}</>;
}
export function ArtifactValidationAction(props: ValidationActionProps) {
  const { button, result } = useArtifactValidationAction(props);
  return <>{button}{result}</>;
}

type ValidationActionProps = {
  completed?: boolean; initial?: Validation; revision?: string; disabled?: boolean; observedAt?: string;
};
export function useArtifactValidationAction({ completed = false, initial, revision, disabled = false, observedAt }: ValidationActionProps) {
  const context=useContext(ValidationContext);
  const [local, setLocal] = useState<Validation>();
  const latest = context?.validation ?? local;
  const matchesRevision = !latest?.revision || latest.revision === revision;
  const validation = matchesRevision ? latest ?? initial ?? { state: "not_run" as const } : initial ?? { state: "not_run" as const };
  const setValidation = context?.setValidation ?? setLocal;
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const [attempt, setAttempt] = useState<{ at: string; failure?: ReturnType<typeof diagnosticApiFailure> }>();
  const [verified, setVerified] = useState<{ value: Validation; at: string }>();
  const active=useRef<AbortController|null>(null);
  const setGlobalPending = context?.setPending;
  useEffect(() => () => {
    const request = active.current;
    if (!request) return;
    active.current = null;
    request.abort();
    setGlobalPending?.(false);
  }, [setGlobalPending]);
  async function run() {
    if(active.current || disabled)return;
    const controller=new AbortController(); active.current=controller;setPending(true);context?.setPending(true);setMessage("");
    try {
      const value=await withGitHubDeadline(async signal=>{
        const result=await apiRequest("/api/diagnostics/repository/validation",{signal},undefined,
          {schema:z.object({validation:validationSchema}),maxBytes:131_072});
        return result.validation;
      }, ARTIFACT_VALIDATION_TIMEOUT_MS+5_000,controller.signal);
      if(active.current===controller) {
        const at = new Date().toISOString();
        setAttempt({ at });
        if (value.state !== "unavailable") setVerified({ value, at });
        setValidation(value);
        if(value.state==="unavailable"){
          const evidence=value.executionDiagnostic;
          setMessage(evidence
            ? `Repository validation is unavailable. ${failureCauseLabel(evidence.cause)}${evidence.upstreamStatus===undefined?"":` (HTTP ${evidence.upstreamStatus})`}.`
            : "Repository validation is temporarily unavailable.");
        }
      }
    } catch (failure) {
      if(active.current===controller){
        setAttempt({ at: new Date().toISOString(), failure: diagnosticApiFailure(failure) });
        setValidation({state:"unavailable",revision});
        setMessage(failure instanceof GitHubRequestTimeoutError ? "Repository validation timed out."
          : apiErrorMessage(failure,"Repository validation is temporarily unavailable."));
      }
    } finally {
      if(active.current===controller){active.current=null;setPending(false);context?.setPending(false);}
    }
  }
  const unavailable = validation.state === "unavailable";
  const retained = unavailable && verified && (!verified.value.revision || verified.value.revision === revision) ? verified : undefined;
  const evidence = retained?.value ?? validation;
  function details(value: Validation) {
    return {
      state: value.state, revision: value.revision, validCount: value.validCount, invalidCount: value.invalidCount,
      ...diagnosticValidationCodes(value.errors, value.omittedErrorCount), failure: value.executionDiagnostic,
    };
  }
  useDiagnosticEvidence("validation", diagnosticEvidence(
    evidence.state === "not_run" || unavailable && !retained ? undefined : details(evidence),
    retained?.at ?? (matchesRevision ? attempt?.at ?? observedAt : observedAt),
    { pending, attemptedAt: unavailable ? attempt?.at ?? observedAt : undefined,
      failure: attempt?.failure ?? (unavailable && validation.executionDiagnostic ? {
        cause: validation.executionDiagnostic.cause, httpStatus: validation.executionDiagnostic.upstreamStatus,
      } : undefined) },
  ));

  const button = <button type="button" className={buttonStyles.secondary} disabled={pending || disabled} aria-busy={pending} onClick={run}>
    <PendingButtonContent pending={pending}>{pending ? "Validating…" : completed || validation.state !== "not_run" ? "Validate artifacts again" : "Validate artifacts"}</PendingButtonContent>
  </button>;
  const displayTime = retained?.at ?? (matchesRevision ? attempt?.at ?? observedAt : observedAt);
  const result = <div id="artifact-validation" tabIndex={-1} className="grid gap-2">
    <h3 className="font-semibold">Artifact validation</h3>
    <DiagnosticResult pending={pending} observedAt={evidence.state === "not_run" || unavailable && !retained ? undefined : displayTime}
      error={matchesRevision ? message : undefined}
      empty={matchesRevision ? "Validation has not been run." : "The repository revision changed. Validate the current snapshot again."}>
      {evidence.state !== "not_run" && !(unavailable && !retained) && <DiagnosticDetails title="Validation results">
        <div id="artifact-validation-result" tabIndex={-1}>
          <DiagnosticFields fields={[["Validation", evidence.state], ["Valid artifacts", evidence.validCount ?? "Unknown"], ["Invalid artifacts", evidence.invalidCount ?? "Unknown"]]} />
        </div>
        {evidence.errors?.map((error, index) => <p key={index}><code>{error.path}</code> {error.message}</p>)}
        {evidence.omittedErrorCount ? <p>{evidence.omittedErrorCount} additional validation errors omitted.</p> : null}
      </DiagnosticDetails>}
    </DiagnosticResult>
  </div>;
  return { button, result };
}

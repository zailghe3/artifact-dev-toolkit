"use client";

import { z } from "zod";
import {buttonStyles} from "@/components/Ui";
import {PendingButtonContent} from "@/components/PendingButtonContent";
import { apiErrorMessage, apiRequest } from "@/lib/api-request";
import { failureCauseLabel } from "@/lib/failure-cause-label";
import type { CatalogueRefreshAvailability } from "@/lib/diagnostics-model";
import { executionFailureEvidenceSchema } from "../adt-runtime/src/provider-execution.ts";
import { catalogueDiagnosticMessage } from "@/lib/catalogue-presentation";
import { useDiagnosticEvidence } from "./DiagnosticCopyActions";
import { DiagnosticResult } from "./DiagnosticSection";
import { useDiagnosticRequest } from "./useDiagnosticRequest";

const guidance: Record<Exclude<CatalogueRefreshAvailability, { available: true }>["reason"], string> = {
  local_backend: "Manual catalogue refresh is not used by the local file backend.",
  cache_binding_missing: "Configure the catalogue cache binding before refreshing.",
  repository_identity_missing: "Repository details are unavailable. Reauthorize repository access before refreshing.",
  installation_identity_missing: "Repository installation details are unavailable. Reauthorize repository access before refreshing.",
  authorization_unavailable: "Restore repository authorization before refreshing the catalogue.",
  authentication_unavailable: "Repository read access could not be verified. Resolve the authentication problem before refreshing.",
  read_permission_missing: "Restore repository read access before refreshing the catalogue.",
  read_permission_unverified: "Repository read access could not be verified. Reauthorize repository access before refreshing.",
  configuration_invalid: "Correct the GitHub App configuration before refreshing the catalogue.",
};

const receipt = z.strictObject({
  revision: z.string().min(1).max(64),
  refreshedAt: z.string().refine(value => Number.isFinite(Date.parse(value))),
  cacheState: z.enum(["fresh", "refreshed", "stale", "degraded"]),
  staleReason: z.enum(["repository_unavailable", "rate_limited"]).optional(),
  staleDiagnostic: executionFailureEvidenceSchema.optional(),
  cacheDiagnostic: executionFailureEvidenceSchema.optional(),
});

export function CatalogueRefreshControls({ availability, onRefreshed, disabled }: {
  availability: CatalogueRefreshAvailability; onRefreshed?: () => void; disabled?: boolean;
}) {
  const query = useDiagnosticRequest<{ action: "refresh" | "rebuild"; receipt: z.infer<typeof receipt> }>();
  async function refresh(full = false) {
    if (disabled || !availability.available) return;
    const result = await query.run(async () => ({
      action: full ? "rebuild" : "refresh",
      receipt: await apiRequest("/api/artifacts/refresh", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ full }),
      }, undefined, { schema: receipt, maxBytes: 32_768 }),
    }), "Catalogue refresh could not be verified.", {
      errorMessage: error => apiErrorMessage(error, "Catalogue refresh could not be verified.", "Check the catalogue observation before refreshing again."),
    });
    if (result) onRefreshed?.();
  }
  const last = query.current?.value.receipt;
  const message = last?.cacheState === "stale"
    ? "The last successful catalogue is still in use." + (last.staleDiagnostic?.cause || last.staleReason
      ? " " + failureCauseLabel(last.staleDiagnostic?.cause ?? last.staleReason!) + "." : "")
    : last?.cacheState === "degraded" ? "Repository data is available. " + (last.cacheDiagnostic
      ? catalogueDiagnosticMessage(last.cacheDiagnostic) : "The catalogue cache reported a problem.")
      : last ? "Catalogue refresh completed." : undefined;
  useDiagnosticEvidence("catalogueAction", query.evidence(({ action, receipt }) => ({
    action, revision: receipt.revision, refreshedAt: receipt.refreshedAt, outcome: receipt.cacheState,
    failure: receipt.staleDiagnostic ?? receipt.cacheDiagnostic,
  })));
  return <div className="grid gap-2">
    {availability.available ? <div className="flex flex-wrap gap-2">
      <button type="button" disabled={query.pending || disabled} aria-busy={query.pending} onClick={() => void refresh()} className={buttonStyles.secondary}>
        <PendingButtonContent pending={query.pending}>Refresh catalogue</PendingButtonContent>
      </button>
      <button type="button" disabled={query.pending || disabled} aria-busy={query.pending} onClick={() => void refresh(true)} className={buttonStyles.secondary}>
        <PendingButtonContent pending={query.pending}>Full rebuild</PendingButtonContent>
      </button>
    </div> : <p className="text-sm text-muted-foreground">{guidance[availability.reason]}</p>}
    {(query.pending || query.current || query.failure) && <DiagnosticResult pending={query.pending} observedAt={query.current?.observedAt} error={query.failure?.message}>
      {!query.pending && message && <p role="status">{message}</p>}
    </DiagnosticResult>}
  </div>;
}

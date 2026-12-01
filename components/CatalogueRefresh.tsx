"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { z } from "zod";
import {buttonStyles} from "@/components/Ui";
import {PendingButtonContent} from "@/components/PendingButtonContent";
import { apiErrorMessage, apiRequest } from "@/lib/api-request";
import { failureCauseLabel } from "@/lib/failure-cause-label";
import type { CatalogueRefreshAvailability } from "@/lib/diagnostics-model";
import { executionFailureEvidenceSchema } from "../adt-runtime/src/provider-execution.ts";
import { catalogueDiagnosticMessage } from "@/lib/catalogue-presentation";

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

function AvailableCatalogueRefreshControls({ onRefreshed }: { onRefreshed?: () => void }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const router = useRouter();
  async function refresh(full = false) {
    if (pending) return;
    setPending(true); setError("");
    try {
      const result = await apiRequest("/api/artifacts/refresh", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ full }),
      }, undefined, { schema: receipt, maxBytes: 32_768 });
      if (result.cacheState === "stale") {
        const reason = result.staleDiagnostic?.cause ?? result.staleReason;
        setError("The last successful catalogue is still in use." + (reason ? " " + failureCauseLabel(reason) + "." : ""));
      } else if (result.cacheState === "degraded") {
        setError("Repository data is available. " + (result.cacheDiagnostic
          ? catalogueDiagnosticMessage(result.cacheDiagnostic) : "The catalogue cache reported a problem."));
      }
      if (onRefreshed) onRefreshed();
      else router.refresh();
    } catch (failure) {
      setError(apiErrorMessage(failure, "Catalogue refresh could not be verified.", "Check the catalogue observation before refreshing again."));
    }
    finally { setPending(false); }
  }
  return <div className="space-y-2"><div className="flex flex-wrap gap-2"><button disabled={pending} aria-busy={pending} onClick={() => refresh()} className={buttonStyles.primary}><PendingButtonContent pending={pending}>{pending ? "Refreshing…" : "Refresh"}</PendingButtonContent></button><button disabled={pending} aria-busy={pending} onClick={() => refresh(true)} className={buttonStyles.secondary}><PendingButtonContent pending={pending}>{pending?"Rebuilding…":"Full rebuild"}</PendingButtonContent></button></div>{error ? <p role="alert" className="text-sm font-semibold text-red-700 dark:text-red-300">{error}</p> : null}</div>;
}

export function CatalogueRefreshControls({ availability, onRefreshed }: { availability: CatalogueRefreshAvailability; onRefreshed?: () => void }) {
  if (!availability.available) return <p className="rounded-xl bg-slate-100 p-3 text-sm font-semibold text-slate-700 dark:bg-slate-800 dark:text-slate-200">{guidance[availability.reason]}</p>;
  return <AvailableCatalogueRefreshControls onRefreshed={onRefreshed} />;
}

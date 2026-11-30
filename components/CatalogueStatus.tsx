import { catalogueStatusMessage, stableRefreshTime } from "@/lib/catalogue-presentation";
import { failureCauseLabel } from "@/lib/failure-cause-label";
import type { ArtifactCatalogueResult } from "@/lib/artifact-catalogue";

export function CatalogueStatus({ refreshedAt, cacheState, staleDiagnostic }: Pick<ArtifactCatalogueResult, "refreshedAt" | "cacheState" | "staleDiagnostic">) {
  const message = catalogueStatusMessage(cacheState);
  if (!message) return null;
  return <aside role={cacheState === "stale" ? "alert" : "status"} className="mb-5 rounded-2xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200">
    <p className="font-semibold">{message}</p>
    {staleDiagnostic && <p className="mt-1">{failureCauseLabel(staleDiagnostic.cause)}{staleDiagnostic.upstreamStatus !== undefined && ` (HTTP ${staleDiagnostic.upstreamStatus})`}.</p>}
    <p className="mt-1">Last successful refresh: <time dateTime={refreshedAt}>{stableRefreshTime(refreshedAt)}</time></p>
  </aside>;
}

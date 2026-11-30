import { NextResponse } from "next/server";
import { requireApiDiagnosticsAccess } from "@/lib/auth";
import { noStoreHeaders } from "@/lib/auth-core";
import { getFreshInfrastructureFreshnessSnapshot, getInfrastructureFreshnessSnapshot } from "@/lib/infrastructure-freshness-live";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const session = await requireApiDiagnosticsAccess(request);
  if (session instanceof Response) return session;
  try {
    const refresh = new URL(request.url).searchParams.get("refresh") === "1";
    const snapshot = refresh ? await getFreshInfrastructureFreshnessSnapshot() : await getInfrastructureFreshnessSnapshot();
    return NextResponse.json(snapshot, { headers: noStoreHeaders });
  } catch {
    return NextResponse.json(
      {
        state: "unknown",
        checkedAt: new Date().toISOString(),
        redeployTargets: [],
        components: {
          worker: { state: "unknown", unknownReason: "observation_unavailable" },
          runtime: { state: "unknown", unknownReason: "observation_unavailable" },
          runner: { state: "unknown", unknownReason: "observation_unavailable" },
        },
      },
      { headers: noStoreHeaders },
    );
  }
}

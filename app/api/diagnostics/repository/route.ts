import { NextResponse } from "next/server";
import { requireApiRepositoryAccess } from "@/lib/auth";
import { generateRepositoryDiagnostics } from "@/lib/repository-diagnostics";
import { diagnosticObservationFailure } from "@/lib/diagnostic-observations";
import { noStoreHeaders } from "@/lib/auth-core";

export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  const auth = await requireApiRepositoryAccess(request);
  if (auth instanceof Response) return auth;
  try { return NextResponse.json(await generateRepositoryDiagnostics(auth.session), {headers:noStoreHeaders}); }
  catch (error) {
    const failure=diagnosticObservationFailure(error);
    return NextResponse.json({error:"Repository diagnostics are temporarily unavailable.",code:"repository_diagnostics_unavailable",
      requestId:failure.requestId,executionDiagnostic:failure.execution}, {status:503,headers:noStoreHeaders});
  }
}

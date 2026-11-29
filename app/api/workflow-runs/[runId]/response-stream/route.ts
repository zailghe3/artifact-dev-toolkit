import { z } from "zod";
import { conversationIdSchema } from "../../../../../adt-runtime/src/conversation-contract";
import type { ResponseStreamBatch } from "../../../../../adt-runtime/src/response-stream-contract";
import { requireApiRepositoryAccess } from "@/lib/auth";
import { noStoreHeaders } from "@/lib/auth-core";
import { workflowError } from "@/lib/workflow-http";
import { workflowRepositoryContext } from "@/lib/workflow-run-admission";
import { workflowRuntimeCommand } from "@/lib/workflow-services";

export async function GET(request: Request, { params }: { params: Promise<{ runId: string }> }) {
  const auth = await requireApiRepositoryAccess(request);
  if (auth instanceof Response) return auth;
  try {
    const runId = conversationIdSchema.parse((await params).runId);
    const scope = workflowRepositoryContext(auth.access);
    const url = new URL(request.url);
    const after = z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
      .parse(request.headers.get("last-event-id") ?? url.searchParams.get("after") ?? 0);
    const load = (revision: number) => workflowRuntimeCommand<ResponseStreamBatch>({
      operation: "runs.stream", repositoryId: scope.repositoryId, scope, runId, after: revision,
    });
    const initial = await load(after);
    if (!request.headers.get("accept")?.includes("text/event-stream")) return Response.json(initial, { headers: noStoreHeaders });
    const encoder = new TextEncoder();
    let stopped = false;
    let pause: ReturnType<typeof setTimeout> | undefined;
    let resume: (() => void) | undefined;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        const stop = () => { stopped = true; clearTimeout(pause); resume?.(); };
        request.signal.addEventListener("abort", stop, { once: true });
        const start = Date.now();
        void (async () => {
          let next = initial;
          try {
            while (!stopped && Date.now() - start < 22_000) {
              if (next.entries.length || next.snapshot) controller.enqueue(encoder.encode(`id: ${next.revision}\ndata: ${JSON.stringify(next)}\n\n`));
              else controller.enqueue(encoder.encode(": heartbeat\n\n"));
              await new Promise<void>(resolve => { resume = resolve; pause = setTimeout(resolve, 750); });
              if (!stopped) next = await load(next.revision);
            }
          } catch { /* Reconnect or poll using the last received revision. */ }
          finally {
            request.signal.removeEventListener("abort", stop);
            if (!stopped) controller.close();
          }
        })();
      },
      cancel() { stopped = true; clearTimeout(pause); resume?.(); },
    }), { headers: { ...noStoreHeaders, "content-type": "text/event-stream; charset=utf-8", "x-accel-buffering": "no" } });
  } catch (error) { return workflowError(error); }
}

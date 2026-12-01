import { z } from "zod";

export type ResponseDelta = { type: "text"; delta: string } | { type: "discard" };
export type ResponseSink = (event: ResponseDelta) => Promise<void>;
export const RESPONSE_STREAM_CAPABILITY = "conversation:response-updates-v1";
export const modelStreamIdentitySchema = z.object({
  continuationId: z.string().regex(/^[a-f0-9]{64}$/), revision: z.number().int().positive(),
}).strict();
export type ModelStreamIdentity = z.infer<typeof modelStreamIdentitySchema>;

export type ResponseStream = {
  activationId: string; nodeId: string; generation: number; iteration: number; attempt: number;
  turn: number; revision: number; text: string; state: "provisional" | "settled" | "discarded" | "interrupted" | "committed";
};
export type ResponseStreamBatch = { revision: number; entries: ResponseStream[]; snapshot?: true };

export const responseStreamBatchSchema = z.object({
  revision: z.int().min(0),
  entries: z.array(z.object({
    activationId: z.string().min(1).max(128), nodeId: z.string().min(1).max(256),
    generation: z.int().positive(), iteration: z.int().positive(), attempt: z.int().positive(),
    turn: z.int().positive(), revision: z.int().positive(), text: z.string().max(65_536),
    state: z.enum(["provisional", "settled", "discarded", "interrupted", "committed"]),
  }).strict()).max(16),
  snapshot: z.literal(true).optional(),
}).strict();


export function mergeResponseStreams(previous: Record<string, ResponseStream>, entries: ResponseStream[], generation: number) {
  let next = previous;
  for (const entry of entries) {
    if (entry.generation !== generation || entry.revision <= (next[entry.activationId]?.revision ?? 0)) continue;
    if (next === previous) next = { ...previous };
    Object.defineProperty(next, entry.activationId, { value: entry, enumerable: true, configurable: true, writable: true });
  }
  return next;
}

export function reconcileResponseStreams(previous: { revision: number; entries: Record<string, ResponseStream> },
  batch: ResponseStreamBatch, generation: number) {
  if (batch.revision <= previous.revision) return previous;
  return { revision: batch.revision, entries: mergeResponseStreams(batch.snapshot ? {} : previous.entries, batch.entries, generation) };
}

type ResponseCause = "runner_response_redirected" | "runner_response_media_type_invalid" |
 "runner_response_too_large" | "runner_response_body_unreadable" | "runner_response_json_invalid";

export class RunnerResponseError extends Error {
 constructor(readonly causeCode: ResponseCause, readonly httpStatus: number) {
  super(causeCode);
 }
}

export async function readRunnerResponseJson(response: Response, byteLimit: number): Promise<unknown> {
 const fail = (cause: ResponseCause) => new RunnerResponseError(cause, response.status);
 const initialFailure = response.status >= 300 && response.status < 400 ? "runner_response_redirected"
  : Number(response.headers.get("content-length")) > byteLimit ? "runner_response_too_large"
  : !response.headers.get("content-type")?.toLowerCase().startsWith("application/json") ? "runner_response_media_type_invalid"
  : undefined;
 if (initialFailure) {
  void response.body?.cancel().catch(() => undefined);
  throw fail(initialFailure);
 }
 const reader = response.body?.getReader();
 if (!reader) throw fail("runner_response_body_unreadable");
 const chunks: Uint8Array[] = [];
 let size = 0;
 try {
  for (;;) {
   const { done, value } = await reader.read();
   if (done) break;
   size += value.byteLength;
   if (size > byteLimit) {
    void reader.cancel().catch(() => undefined);
    throw fail("runner_response_too_large");
   }
   chunks.push(value);
  }
 } catch (error) {
  throw error instanceof RunnerResponseError ? error : fail("runner_response_body_unreadable");
 } finally {
  reader.releaseLock();
 }
 try {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)));
 } catch {
  throw fail("runner_response_json_invalid");
 }
}

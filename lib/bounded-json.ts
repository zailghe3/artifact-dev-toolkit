export async function readBoundedText(request:Pick<Request,"headers"|"body">,max=131072){const declaredHeader=request.headers.get("content-length"),declared=declaredHeader===null?undefined:Number(declaredHeader);if(declared!==undefined&&(!Number.isFinite(declared)||declared<0||declared>max))throw new Error("body_too_large");const reader=request.body?.getReader();if(!reader)throw new Error("invalid_json");const chunks:Uint8Array[]=[];let size=0;for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>max){await reader.cancel();throw new Error("body_too_large")}chunks.push(value)}const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength}let text:string;try{text=new TextDecoder("utf-8",{fatal:true}).decode(bytes)}catch{throw new Error("invalid_json")}return text}

export async function readBoundedJson(request:Pick<Request,"headers"|"body">,max=131072){
 const text=await readBoundedText(request,max);
 try{return JSON.parse(text) as unknown}catch{throw new Error("invalid_json")}
}

export class ResponseJsonError extends Error {
 readonly causeCode: "response_too_large" | "response_body_unreadable" | "response_json_invalid";
 readonly upstreamStatus?: number;
 constructor(causeCode: ResponseJsonError["causeCode"], upstreamStatus?: number) {
  super(causeCode === "response_too_large" ? "oversized" : "malformed");
  this.causeCode = causeCode;
  this.upstreamStatus = upstreamStatus;
 }
}

export async function readResponseJson(response: Response, maxBytes: number): Promise<unknown> {
 if (Number(response.headers.get("content-length")) > maxBytes) {
  void response.body?.cancel().catch(() => undefined);
  throw new ResponseJsonError("response_too_large", response.status);
 }
 let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
 try { reader = response.body?.getReader(); }
 catch { throw new ResponseJsonError("response_body_unreadable", response.status); }
 if (!reader) throw new ResponseJsonError("response_body_unreadable", response.status);
 const chunks: Uint8Array[] = [];
 let size = 0;
 try {
  for (;;) {
   const { done, value } = await reader.read();
   if (done) break;
   size += value.byteLength;
   if (size > maxBytes) {
    void reader.cancel().catch(() => undefined);
    throw new ResponseJsonError("response_too_large", response.status);
   }
   chunks.push(value);
  }
 } catch (error) {
  throw error instanceof ResponseJsonError ? error : new ResponseJsonError("response_body_unreadable", response.status);
 } finally {
  reader.releaseLock();
 }
 const bytes = new Uint8Array(size);
 let offset = 0;
 for (const chunk of chunks) {
  bytes.set(chunk, offset);
  offset += chunk.byteLength;
 }
 try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
 catch { throw new ResponseJsonError("response_json_invalid", response.status); }
}

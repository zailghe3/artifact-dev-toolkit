export type ProviderRuntimeErrorName = "TypeError" | "AbortError" | "Error";

export const transportReasons = [
 "cross_request_io", "platform_subrequest_limit", "invalid_request_context", "network_connection_lost",
 "dns_failure", "connection_refused", "tls_failure", "timeout", "aborted", "fetch_type_error", "unknown",
] as const;
export type ProviderTransportReason = typeof transportReasons[number];

const names=new Set<ProviderRuntimeErrorName>(["TypeError","AbortError","Error"]);
const object=(value:unknown):value is Record<string,unknown>=>Boolean(value)&&typeof value==="object"&&!Array.isArray(value);
const dnsCodes = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_FAIL", "ENODATA"]);
const timeoutCodes = new Set(["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);
const tlsCodes = new Set(["CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN",
 "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "ERR_TLS_CERT_ALTNAME_INVALID", "ERR_SSL_WRONG_VERSION_NUMBER"]);
const lostCodes = new Set(["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"]);

/** Reduce a platform exception to allowlisted metadata; raw messages never escape. */
export function classifyTransportException(error:unknown):{reason:ProviderTransportReason;runtimeErrorName?:ProviderRuntimeErrorName}{
 const values:unknown[]=[];
 for (let value=error;object(value)&&values.length<4;value=value.cause) values.push(value);
 const messages=values.flatMap(value=>object(value)&&typeof value.message==="string"?[value.message.toLowerCase()]:[]);
 const codes=values.flatMap(value=>object(value)&&typeof value.code==="string"?[value.code]:[]);
 const name=values.flatMap(value=>object(value)&&typeof value.name==="string"?[value.name]:[]).find(value=>names.has(value as ProviderRuntimeErrorName)) as ProviderRuntimeErrorName|undefined;
 const reason:ProviderTransportReason=
  messages.some(value=>/^too many subrequests\.?(?:$|\s)/.test(value))?"platform_subrequest_limit":
  messages.some(value=>value.includes("cannot perform i/o on behalf of a different request")||value.includes("different request context"))?"cross_request_io":
  messages.some(value=>value.includes("outside of a request context")||value.includes("outside a valid request context")||value.includes("no request context")||value.includes("invalid request context"))?"invalid_request_context":
  values.some(value=>object(value)&&value.name==="TimeoutError")||codes.some(code=>timeoutCodes.has(code))?"timeout":
  codes.some(code=>dnsCodes.has(code))?"dns_failure":
  codes.includes("ECONNREFUSED")?"connection_refused":
  codes.some(code=>tlsCodes.has(code))?"tls_failure":
  codes.some(code=>lostCodes.has(code))||messages.some(value=>value.includes("network connection lost"))?"network_connection_lost":
  name==="AbortError"?"aborted":name==="TypeError"?"fetch_type_error":"unknown";
 return{reason,runtimeErrorName:name};
}
export const isLocalRuntimeTransportRejection=(reason:ProviderTransportReason)=>reason==="cross_request_io"||reason==="invalid_request_context";

export function redactCredentialText(value:string){
 return value
  .replace(/-----BEGIN ((?:[A-Z]+ )*PRIVATE KEY)-----[\s\S]*?-----END \1-----/g,"[redacted private key]")
  .replace(/\b((?:proxy[-_])?authorization|set[-_]cookie|cookie|x-adt-signature|x-adt-nonce)\s*:\s*[^\r\n]*/gi,"$1: [redacted]")
  .replace(/\b(bearer|basic) +[A-Za-z0-9._~+/=-]+/gi,"$1 [redacted]")
  .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]+@/gi,"$1[redacted]@")
  .replace(/\b((?:api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret|password|passphrase|token)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s&;,"']+)/gi,"$1[redacted]")
  .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{36,}|github_pat_[A-Za-z0-9_]{22,}_[A-Za-z0-9_]{59,}|sk-[A-Za-z0-9_-]{12,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|(?:AKIA|ASIA)[A-Z0-9]{16})\b/g,"[redacted]");
}

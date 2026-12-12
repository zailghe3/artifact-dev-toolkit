import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { BlockList, SocketAddress, isIP } from "node:net";
import { Agent, fetch as nodeFetch } from "undici";
import { createPinnedLookup } from "./pinned-lookup.ts";
import { parseOllamaConfiguration, type OllamaConfiguration } from "./ollama-configuration.ts";
import { RuntimeFailure } from "./provider-execution.ts";
import type { ProviderHttpDependencies } from "./provider-http.ts";

const denied = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["168.63.129.16", 32], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) denied.addSubnet(address, prefix, "ipv4");

const globalIpv6 = new BlockList();
globalIpv6.addSubnet("2000::", 3, "ipv6");
for (const [address, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
] as const) denied.addSubnet(address, prefix, "ipv6");

export function isAllowedOllamaAddress(address: string) {
  const ip = isIP(address);
  if (ip === 4) return !denied.check(address, "ipv4");
  if (ip !== 6 || address.includes("%")) return false;
  const canonical = new SocketAddress({ address, family: "ipv6" }).address;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(canonical);
  if (mapped) return isAllowedOllamaAddress(mapped[1]);
  return globalIpv6.check(canonical, "ipv6") && !denied.check(canonical, "ipv6");
}

const invalid = () => new RuntimeFailure("configuration_invalid",
  "The Ollama destination is invalid or resolves to a prohibited address.");
const paths = new Map([["/api/tags", "GET"], ["/api/show", "POST"], ["/api/chat", "POST"],
  ["/api/embed", "POST"], ["/v1/embeddings", "POST"]]);
const maxRequestBytes = 12_000_000;

export function validateDirectOllamaConfiguration(configuration: unknown): OllamaConfiguration {
  let safe: OllamaConfiguration;
  try { safe = parseOllamaConfiguration(configuration); } catch { throw invalid(); }
  const hostname = new URL(safe.baseUrl).hostname.replace(/^\[|\]$/g, "");
  const name = hostname.toLowerCase().replace(/\.$/, "");
  if ((isIP(hostname) && !isAllowedOllamaAddress(hostname)) || name === "localhost" ||
      name.endsWith(".localhost") || name === "metadata" || name === "metadata.google.internal") throw invalid();
  return safe;
}

/** One validated set of addresses. Undici uses them directly while preserving HTTP Host and TLS SNI. */
export async function withDirectOllama<T>(
  configuration: unknown, timeoutMs: number, dependencies: ProviderHttpDependencies,
  work: (configuration: OllamaConfiguration, dependencies: ProviderHttpDependencies) => Promise<T>,
  resolve: (hostname: string) => Promise<LookupAddress[]> = hostname => lookup(hostname, { all: true }),
): Promise<T> {
  const safe = validateDirectOllamaConfiguration(configuration);
  const hostname = new URL(safe.baseUrl).hostname.replace(/^\[|\]$/g, "");
  const ip = isIP(hostname);
  let dispatcher: Agent | undefined;
  if (!dependencies.fetcher && !ip) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const addresses = await Promise.race([
        resolve(hostname),
        new Promise<never>((_, reject) => { timer = setTimeout(reject, Math.min(5_000, timeoutMs)); }),
      ]);
      if (!addresses.length || addresses.some(({ address, family }) => isIP(address) !== family ||
          !isAllowedOllamaAddress(address))) throw invalid();
      dispatcher = new Agent({ connect: { lookup: createPinnedLookup(hostname, addresses) },
        headersTimeout: timeoutMs + 1_000, bodyTimeout: timeoutMs + 1_000 });
    } catch (error) {
      if (error instanceof RuntimeFailure) throw error;
      throw new RuntimeFailure("provider_unavailable", "The Ollama hostname could not be resolved.", { cause: "dns_failure" });
    } finally { clearTimeout(timer); }
  }
  dispatcher ??= dependencies.fetcher ? undefined : new Agent({ headersTimeout: timeoutMs + 1_000,
    bodyTimeout: timeoutMs + 1_000 });
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== safe.baseUrl || url.username || url.password || url.search || url.hash ||
        paths.get(url.pathname) !== init?.method ||
        (init?.body != null && (typeof init.body !== "string" || Buffer.byteLength(init.body) > maxRequestBytes))) throw invalid();
    const request = { ...init, redirect: "manual" as const };
    return dependencies.fetcher ? dependencies.fetcher(url.href, request)
      : nodeFetch(url, { ...request, dispatcher } as Parameters<typeof nodeFetch>[1]) as unknown as Promise<Response>;
  };
  try { return await work(safe, { ...dependencies, fetcher }); }
  finally { await dispatcher?.destroy().catch(() => undefined); }
}

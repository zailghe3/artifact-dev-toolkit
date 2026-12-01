import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Let Cloudflare handle transport compression for streamed responses.
  compress: false,
  // Runtime contracts are also bundled into the Worker. Use the app's Zod
  // instance so their imports do not bundle a second install of the same package.
  turbopack: { resolveAlias: { zod: "./node_modules/zod/index.js" } },
};

initOpenNextCloudflareForDev();

export default nextConfig;

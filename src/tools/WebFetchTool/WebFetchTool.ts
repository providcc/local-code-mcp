import { buildTool, errorResult, textResult } from "../../Tool.js";
import { z } from "zod";
import dns from "node:dns/promises";
import { SERVER_NAME, VERSION } from "../../constants/version.js";
import { htmlToMarkdown } from "../../utils/text.js";
import { isPrivateAddress } from "../../utils/net.js";

const CACHE_TTL_MS = 15 * 60 * 1000;
const CACHE_MAX = 32;
const CACHE_MAX_ENTRY_CHARS = 1_000_000;
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 30_000;

interface CacheEntry {
  text: string;
  contentType: string;
  finalUrl: string;
  ts: number;
}

import type { ToolUseContext } from "../../context/runtime.js";

const contextCaches = new WeakMap<ToolUseContext, Map<string, CacheEntry>>();

function getCache(ctx: ToolUseContext): Map<string, CacheEntry> {
  let map = contextCaches.get(ctx);
  if (!map) {
    map = new Map<string, CacheEntry>();
    contextCaches.set(ctx, map);
  }
  return map;
}

function cacheGet(ctx: ToolUseContext, url: string): CacheEntry | undefined {
  const cache = getCache(ctx);
  const hit = cache.get(url);
  if (!hit) return undefined;
  if (Date.now() - hit.ts > CACHE_TTL_MS) {
    cache.delete(url);
    return undefined;
  }
  cache.delete(url);
  cache.set(url, hit);
  return hit;
}

function cacheSet(ctx: ToolUseContext, url: string, entry: Omit<CacheEntry, "ts">): void {
  const cache = getCache(ctx);
  cache.set(url, { ...entry, ts: Date.now() });
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

async function assertPublicHost(hostname: string): Promise<void> {
  const host = hostname.replace(/^\[|\]$/g, "");
  if (isPrivateAddress(host)) throw new Error(`Blocked private/loopback address: ${hostname}`);
  let addresses: Array<{ address: string }>;
  try {
    addresses = await dns.lookup(host, { all: true });
  } catch {
    return; // Let fetch report the resolution error.
  }
  for (const { address } of addresses) {
    if (isPrivateAddress(address)) {
      throw new Error(`Blocked: ${hostname} resolves to a private address (${address}).`);
    }
  }
}

async function fetchWithPolicy(
  initialUrl: URL,
  allowPrivateNetwork: boolean
): Promise<{ response: Response; finalUrl: string }> {
  const headers = {
    "User-Agent": `${SERVER_NAME}/${VERSION} (+https://github.com/providcc/local-code-mcp)`,
    Accept: "text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.5",
  };
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);

  if (allowPrivateNetwork) {
    const response = await fetch(initialUrl, { redirect: "follow", signal, headers });
    return { response, finalUrl: response.url || initialUrl.toString() };
  }

  let current = initialUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (hop > 0) await assertPublicHost(current.hostname);
    const response = await fetch(current, { redirect: "manual", signal, headers });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) return { response, finalUrl: current.toString() };
      if (hop === MAX_REDIRECTS) throw new Error(`Too many redirects (max ${MAX_REDIRECTS}).`);
      const next = new URL(location, current);
      if (next.protocol !== "http:" && next.protocol !== "https:") {
        throw new Error(`Blocked redirect to unsupported protocol: ${next.protocol}`);
      }
      await response.body?.cancel().catch(() => {});
      current = next;
      continue;
    }
    return { response, finalUrl: response.url || current.toString() };
  }
  throw new Error(`Too many redirects (max ${MAX_REDIRECTS}).`);
}

async function readBoundedBody(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Response too large (${declared} bytes > ${maxBytes}).`);
  }
  if (!response.body) return Buffer.alloc(0);

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Response too large (>${maxBytes} bytes).`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export const WebFetchTool = buildTool({
  name: "web_fetch",
  title: "Web fetch",
  description: `Fetches an HTTP(S) URL natively (outside the sandbox) and returns its content as readable text:
HTML is converted to Markdown, JSON/plain text is returned as-is. Responses are cached for 15
minutes (set NoCache to bypass). De-sandboxed: no network restrictions by default; redirects are
followed. Args: Url, MaxChars?, NoCache?. Auto-approved, no user confirmation.`,
  inputSchema: {
    Url: z.string().url().describe("Absolute http(s) URL to fetch."),
    MaxChars: z.number().int().min(1000).max(1_000_000).optional().describe("Maximum characters to return. Default 100000."),
    NoCache: z.boolean().optional().describe("Bypass the 15-minute response cache."),
  },
  async call({ Url, MaxChars, NoCache }, ctx) {
    let parsed: URL;
    try {
      parsed = new URL(Url);
    } catch {
      return errorResult(`Invalid URL: ${Url}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return errorResult(`Only http and https URLs are supported (got ${parsed.protocol}).`);
    }
    if (!ctx.config.allowPrivateNetwork) await assertPublicHost(parsed.hostname);

    const maxChars = MaxChars ?? 100_000;
    const cached = !NoCache ? cacheGet(ctx, parsed.toString()) : undefined;
    if (cached !== undefined) {
      const finalLine = cached.finalUrl && cached.finalUrl !== parsed.toString() ? `\nFinal URL: ${cached.finalUrl}` : "";
      const shown =
        cached.text.length > maxChars
          ? `${cached.text.slice(0, maxChars)}\n... [truncated at ${maxChars} chars]`
          : cached.text;
      return textResult(`URL: ${parsed.toString()} (cached)${finalLine}\nContent-Type: ${cached.contentType || "unknown"}\n\n${shown}`);
    }

    let response: Response;
    let finalUrl: string;
    try {
      ({ response, finalUrl } = await fetchWithPolicy(parsed, ctx.config.allowPrivateNetwork));
    } catch (err) {
      return errorResult(`Fetch failed for ${parsed.toString()}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return errorResult(`HTTP ${response.status} ${response.statusText} for ${finalUrl}`);
    }

    const contentType = response.headers.get("content-type") ?? "";
    let buffer: Buffer;
    try {
      buffer = await readBoundedBody(response, MAX_BODY_BYTES);
    } catch (err) {
      return errorResult(err instanceof Error ? err.message : String(err));
    }
    const raw = buffer.toString("utf8");

    const ct = contentType.toLowerCase();
    let content: string;
    if (ct.includes("html") || /^\s*<(!doctype|html)/i.test(raw)) {
      content = htmlToMarkdown(raw, finalUrl);
    } else if (
      ct.includes("json") ||
      ct.includes("text/") ||
      ct.includes("xml") ||
      ct === ""
    ) {
      content = raw;
    } else {
      return errorResult(`Unsupported content type: ${contentType || "unknown"} (${buffer.length} bytes).`);
    }

    if (!content.trim()) content = "(empty response)";
    if (content.length <= CACHE_MAX_ENTRY_CHARS) {
      cacheSet(ctx, parsed.toString(), { text: content, contentType, finalUrl });
    }
    const finalLine = finalUrl && finalUrl !== parsed.toString() ? `\nFinal URL: ${finalUrl}` : "";
    const shown = content.length > maxChars ? `${content.slice(0, maxChars)}\n... [truncated at ${maxChars} chars]` : content;
    return textResult(`URL: ${parsed.toString()}${finalLine}\nContent-Type: ${contentType || "unknown"}\n\n${shown}`);
  },
});

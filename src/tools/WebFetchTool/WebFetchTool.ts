import { buildTool, errorResult, textResult } from "../../Tool.js";
import { z } from "zod";
import { Agent, fetch as restrictedFetch } from "undici";
import { SERVER_NAME, VERSION } from "../../constants/version.js";
import { htmlToMarkdown, htmlToText } from "../../utils/text.js";
import { isPrivateAddress, lookupPublicAddress } from "../../utils/net.js";
import type { ToolUseContext } from "../../context/runtime.js";

const CACHE_TTL_MS = 15 * 60 * 1000;
const CACHE_MAX = 32;
const CACHE_MAX_ENTRY_CHARS = 1_000_000;
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_SECONDS = 30;
const MAX_TIMEOUT_SECONDS = 120;
const FormatEnum = z.enum(["markdown", "text", "html"]);
type Format = z.infer<typeof FormatEnum>;

interface CacheEntry {
  text: string;
  contentType: string;
  finalUrl: string;
  ts: number;
}

const contextCaches = new WeakMap<ToolUseContext, Map<string, CacheEntry>>();
const publicNetworkAgent = new Agent({ connect: { lookup: lookupPublicAddress } });
type FetchResponse = Response | Awaited<ReturnType<typeof restrictedFetch>>;

function getCache(ctx: ToolUseContext): Map<string, CacheEntry> {
  let map = contextCaches.get(ctx);
  if (!map) {
    map = new Map<string, CacheEntry>();
    contextCaches.set(ctx, map);
  }
  return map;
}

function cacheKey(url: string, format: Format): string {
  return `${format}\0${url}`;
}

function cacheGet(ctx: ToolUseContext, key: string): CacheEntry | undefined {
  const cache = getCache(ctx);
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.ts > CACHE_TTL_MS) {
    cache.delete(key);
    return undefined;
  }
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function cacheSet(ctx: ToolUseContext, key: string, entry: Omit<CacheEntry, "ts">): void {
  const cache = getCache(ctx);
  cache.set(key, { ...entry, ts: Date.now() });
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function acceptHeader(format: Format): string {
  switch (format) {
    case "markdown":
      return "text/markdown;q=1.0, text/x-markdown;q=0.9, text/plain;q=0.8, text/html;q=0.7, */*;q=0.1";
    case "text":
      return "text/plain;q=1.0, text/markdown;q=0.9, text/html;q=0.8, */*;q=0.1";
    case "html":
      return "text/html;q=1.0, application/xhtml+xml;q=0.9, text/plain;q=0.8, text/markdown;q=0.7, */*;q=0.1";
  }
}

async function fetchWithPolicy(
  initialUrl: URL,
  allowPrivateNetwork: boolean,
  timeoutMs: number,
  format: Format
): Promise<{ response: FetchResponse; finalUrl: string }> {
  const headers = {
    "User-Agent": `${SERVER_NAME}/${VERSION} (+https://github.com/providcc/local-code-mcp)`,
    Accept: acceptHeader(format),
  };
  const signal = AbortSignal.timeout(timeoutMs);

  if (allowPrivateNetwork) {
    const response = await fetch(initialUrl, { redirect: "follow", signal, headers });
    return { response, finalUrl: response.url || initialUrl.toString() };
  }

  let current = initialUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    // IP literals bypass the DNS lookup hook.
    if (isPrivateAddress(current.hostname)) throw new Error(`Blocked private/loopback address: ${current.hostname}`);
    const response = await restrictedFetch(current, { dispatcher: publicNetworkAgent, redirect: "manual", signal, headers });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) return { response, finalUrl: current.toString() };
      await response.body?.cancel().catch(() => {});
      if (hop === MAX_REDIRECTS) throw new Error(`Too many redirects (max ${MAX_REDIRECTS}).`);
      const next = new URL(location, current);
      if (next.protocol !== "http:" && next.protocol !== "https:") {
        throw new Error(`Blocked redirect to unsupported protocol: ${next.protocol}`);
      }
      current = next;
      continue;
    }
    return { response, finalUrl: response.url || current.toString() };
  }
  throw new Error(`Too many redirects (max ${MAX_REDIRECTS}).`);
}

async function readBoundedBody(response: FetchResponse, maxBytes: number): Promise<Buffer> {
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
HTML is converted to Markdown (Format=markdown, default), plain text (Format=text) or returned as
raw HTML (Format=html); JSON/plain text is returned as-is. Responses are cached for 15 minutes per
URL and format (set NoCache to bypass). De-sandboxed: no network restrictions by default; redirects
are followed. Args: Url, Format?, TimeoutSeconds?, MaxChars?, NoCache?.`,
  inputSchema: {
    Url: z.string().url().describe("Absolute http(s) URL to fetch. Credentials are rejected; fragments are ignored."),
    Format: FormatEnum.optional().describe("Return format: markdown (default), text or html."),
    TimeoutSeconds: z
      .number()
      .int()
      .min(1)
      .max(MAX_TIMEOUT_SECONDS)
      .optional()
      .describe(`Request timeout in seconds (default ${DEFAULT_TIMEOUT_SECONDS}, max ${MAX_TIMEOUT_SECONDS}).`),
    MaxChars: z.number().int().min(1000).max(1_000_000).optional().describe("Maximum characters to return. Default 100000."),
    NoCache: z.boolean().optional().describe("Bypass the 15-minute response cache."),
  },
  async call({ Url, Format, TimeoutSeconds, MaxChars, NoCache }, ctx) {
    let parsed: URL;
    try {
      parsed = new URL(Url);
    } catch {
      return errorResult(`Invalid URL: ${Url}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return errorResult(`Only http and https URLs are supported (got ${parsed.protocol}).`);
    }
    if (parsed.username || parsed.password) {
      return errorResult("URLs with embedded credentials are not supported. Use a header-based API or a token-free URL.");
    }
    // The fragment is never sent; dropping it keeps the cache key stable.
    parsed.hash = "";
    const requestUrl = parsed.toString();
    const format = Format ?? "markdown";
    const maxChars = MaxChars ?? 100_000;
    const key = cacheKey(requestUrl, format);
    const cached = !NoCache ? cacheGet(ctx, key) : undefined;
    if (cached !== undefined) {
      const finalLine = cached.finalUrl && cached.finalUrl !== requestUrl ? `\nFinal URL: ${cached.finalUrl}` : "";
      const shown =
        cached.text.length > maxChars
          ? `${cached.text.slice(0, maxChars)}\n... [truncated at ${maxChars} chars]`
          : cached.text;
      return textResult(`URL: ${requestUrl} (cached)${finalLine}\nContent-Type: ${cached.contentType || "unknown"}\n\n${shown}`);
    }

    const timeoutMs = (TimeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000;
    let response: FetchResponse;
    let finalUrl: string;
    try {
      ({ response, finalUrl } = await fetchWithPolicy(parsed, ctx.config.allowPrivateNetwork, timeoutMs, format));
    } catch (err) {
      const reason = err instanceof Error && err.cause instanceof Error ? err.cause : err;
      return errorResult(`Fetch failed for ${requestUrl}: ${reason instanceof Error ? reason.message : String(reason)}`);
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
      content = format === "html" ? raw : format === "text" ? htmlToText(raw) : htmlToMarkdown(raw, finalUrl);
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
      cacheSet(ctx, key, { text: content, contentType, finalUrl });
    }
    const finalLine = finalUrl && finalUrl !== requestUrl ? `\nFinal URL: ${finalUrl}` : "";
    const shown = content.length > maxChars ? `${content.slice(0, maxChars)}\n... [truncated at ${maxChars} chars]` : content;
    return textResult(`URL: ${requestUrl}${finalLine}\nContent-Type: ${contentType || "unknown"}\n\n${shown}`);
  },
});

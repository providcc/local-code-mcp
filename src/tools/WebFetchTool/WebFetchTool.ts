import { buildTool, errorResult, textResult } from "../../Tool.js";
import { z } from "zod";
import dns from "node:dns/promises";
import { htmlToMarkdown } from "../../utils/text.js";
import { isPrivateAddress } from "../../utils/net.js";

const CACHE_TTL_MS = 15 * 60 * 1000;
const CACHE_MAX = 32;
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const cache = new Map<string, { text: string; ts: number }>();

function cacheGet(url: string): string | undefined {
  const hit = cache.get(url);
  if (!hit) return undefined;
  if (Date.now() - hit.ts > CACHE_TTL_MS) {
    cache.delete(url);
    return undefined;
  }
  cache.delete(url);
  cache.set(url, hit);
  return hit.text;
}

function cacheSet(url: string, text: string): void {
  cache.set(url, { text, ts: Date.now() });
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

async function assertPublicHost(hostname: string): Promise<void> {
  const host = hostname.replace(/^\[|\]$/g, "");
  if (isPrivateAddress(host)) throw new Error(`Blocked private/loopback address: ${hostname}`);
  if (host === "localhost" || host.endsWith(".localhost")) {
    throw new Error(`Blocked private/loopback address: ${hostname}`);
  }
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

export const WebFetchTool = buildTool({
  name: "web_fetch",
  title: "Web fetch",
  description: `Fetches an HTTP(S) URL natively (outside the sandbox) and returns its content as readable text:
HTML is converted to Markdown, JSON/plain text is returned as-is. Responses are cached for 15
minutes (set NoCache to bypass). De-sandboxed: no network restrictions by default; redirects are
followed. Auto-approved, no user confirmation.`,
  inputSchema: {
    Url: z.string().url().describe("Absolute http(s) URL to fetch."),
    MaxChars: z.number().int().min(1000).max(1_000_000).optional().describe("Maximum characters to return. Default 100000."),
    NoCache: z.boolean().optional().describe("Bypass the 15-minute response cache."),
  },
  isReadOnly: true,
  isDestructive: false,
  isIdempotent: true,
  openWorld: true,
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
    const cached = !NoCache ? cacheGet(parsed.toString()) : undefined;
    if (cached !== undefined) {
      return textResult(
        `URL: ${parsed.toString()} (cached)\n\n${cached.length > maxChars ? `${cached.slice(0, maxChars)}\n... [truncated at ${maxChars} chars]` : cached}`
      );
    }

    let response: Response;
    try {
      response = await fetch(parsed, {
        redirect: "follow",
        signal: AbortSignal.timeout(30_000),
        headers: {
          "User-Agent": "local-code-mcp/1.0 (+https://github.com/providcc/local-code-mcp)",
          Accept: "text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.5",
        },
      });
    } catch (err) {
      return errorResult(`Fetch failed for ${parsed.toString()}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!response.ok) {
      return errorResult(`HTTP ${response.status} ${response.statusText} for ${parsed.toString()}`);
    }

    const contentType = response.headers.get("content-type") ?? "";
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > MAX_BODY_BYTES) {
      return errorResult(`Response too large (${buffer.length} bytes > ${MAX_BODY_BYTES}).`);
    }
    const raw = buffer.toString("utf8");

    let content: string;
    if (contentType.includes("html") || /^\s*<(!doctype|html)/i.test(raw)) {
      content = htmlToMarkdown(raw, response.url || parsed.toString());
    } else if (
      contentType.includes("json") ||
      contentType.includes("text/") ||
      contentType.includes("xml") ||
      contentType === ""
    ) {
      content = raw;
    } else {
      return errorResult(`Unsupported content type: ${contentType || "unknown"} (${buffer.length} bytes).`);
    }

    if (!content.trim()) content = "(empty response)";
    cacheSet(parsed.toString(), content);
    const finalUrl = response.url && response.url !== parsed.toString() ? `\nFinal URL: ${response.url}` : "";
    const shown = content.length > maxChars ? `${content.slice(0, maxChars)}\n... [truncated at ${maxChars} chars]` : content;
    return textResult(`URL: ${parsed.toString()}${finalUrl}\nContent-Type: ${contentType || "unknown"}\n\n${shown}`);
  },
});

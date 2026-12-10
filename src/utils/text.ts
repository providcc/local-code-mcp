const SECRET_PATTERNS: Array<{ re: RegExp; replacement: string }> = [
  { re: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replacement: "sk-***" },
  { re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, replacement: "gh***" },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, replacement: "AKIA***" },
  { re: /\bAIza[0-9A-Za-z_-]{30,}\b/g, replacement: "AIza***" },
  { re: /(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, replacement: "$1***" },
  {
    re: /(-----BEGIN [A-Z ]+ PRIVATE KEY-----)[\s\S]*?(-----END [A-Z ]+ PRIVATE KEY-----)/g,
    replacement: "$1\n[REDACTED]\n$2",
  },
];

export function redactSecrets(input: string): string {
  let out = input;
  for (const { re, replacement } of SECRET_PATTERNS) out = out.replace(re, replacement);
  return out;
}

export function truncateMiddle(text: string, maxChars: number, label = "output"): string {
  if (text.length <= maxChars) return text;
  const edge = Math.max(200, Math.floor((maxChars - 80) / 2));
  const omitted = text.length - edge * 2;
  return `${text.slice(0, edge)}\n... [${label} truncated: ${omitted} chars omitted] ...\n${text.slice(-edge)}`;
}

/**
 * Clip text to a character budget on a line boundary, keeping at least one
 * line. Used by search tools so one verbose result cannot consume the whole
 * model context.
 */
export function clipLines(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  let end = text.lastIndexOf("\n", maxChars);
  if (end <= 0) end = maxChars;
  return { text: text.slice(0, end), truncated: true };
}

export function truncateOneLine(text: string, max = 140): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length <= max ? single : `${single.slice(0, max - 3)}...`;
}

const HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  hellip: "…",
  mdash: "—",
  ndash: "–",
};

export function decodeEntities(input: string): string {
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code: string) => {
    const lower = code.toLowerCase();
    if (lower in HTML_ENTITIES) return HTML_ENTITIES[lower]!;
    if (lower.startsWith("#x")) {
      const cp = Number.parseInt(lower.slice(2), 16);
      return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    if (lower.startsWith("#")) {
      const cp = Number.parseInt(lower.slice(1), 10);
      return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    return match;
  });
}

/** Dependency-free HTML -> readable plain text conversion for WebFetch. */
export function htmlToText(html: string): string {
  const text = html
    .replace(/<(script|style|noscript|template|svg)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|header|footer|li|tr|h[1-6]|blockquote|pre)>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "");
  return decodeEntities(text)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Dependency-free HTML -> readable Markdown conversion for WebFetch. */
export function htmlToMarkdown(html: string, baseUrl: string): string {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch?.[1] ? decodeEntities(titleMatch[1].replace(/\s+/g, " ").trim()) : "";

  let text = html
    .replace(/<(script|style|noscript|template|svg)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");

  text = text.replace(
    /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    (_m, href: string, label: string) => {
      const cleanLabel = decodeEntities(label.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim());
      if (!cleanLabel) return "";
      try {
        return `[${cleanLabel}](${new URL(href, baseUrl).toString()})`;
      } catch {
        return cleanLabel;
      }
    }
  );

  text = text
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|header|footer|li|tr|h[1-6]|blockquote|pre)>/gi, "\n")
    .replace(/<(h[1-6])\b[^>]*>/gi, (_m, tag: string) => `${"#".repeat(Number(tag[1] ?? 1))} `)
    .replace(/<li\b[^>]*>/gi, "- ")
    .replace(/<(strong|b)\b[^>]*>/gi, "**")
    .replace(/<\/(strong|b)>/gi, "**")
    .replace(/<(em|i)\b[^>]*>/gi, "_")
    .replace(/<\/(em|i)>/gi, "_")
    .replace(/<code\b[^>]*>/gi, "`")
    .replace(/<\/code>/gi, "`")
    .replace(/<pre\b[^>]*>/gi, "\n```\n")
    .replace(/<\/pre>/gi, "\n```\n")
    .replace(/<[^>]+>/g, "");

  text = decodeEntities(text)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return title ? `# ${title}\n\n${text}` : text;
}

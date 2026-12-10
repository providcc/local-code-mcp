import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Special device files that hang forever or stream infinitely if read. */
const BLOCKED_DEVICE_PATHS = new Set([
  "/dev/zero",
  "/dev/random",
  "/dev/urandom",
  "/dev/full",
  "/dev/stdin",
  "/dev/tty",
  "/dev/console",
  "/dev/stdout",
  "/dev/stderr",
  "/dev/fd/0",
  "/dev/fd/1",
  "/dev/fd/2",
]);

export function isBlockedDevicePath(filePath: string): boolean {
  const normalized = path.posix.normalize(filePath.replace(/\\/g, "/"));
  if (BLOCKED_DEVICE_PATHS.has(normalized)) return true;
  if (normalized.startsWith("/proc/") && /\/fd\/[012]$/.test(normalized)) return true;
  return false;
}

const NARROW_NO_BREAK_SPACE = "\u202F";

/** macOS screenshots use either a regular space or U+202F before AM/PM. */
export function getAlternateScreenshotPath(filePath: string): string | undefined {
  const base = path.basename(filePath);
  const match = base.match(/^(.+)([ \u202F])(AM|PM)(\.png)$/i);
  if (!match) return undefined;
  const altSpace = match[2] === " " ? NARROW_NO_BREAK_SPACE : " ";
  return path.join(path.dirname(filePath), `${match[1]}${altSpace}${match[3]}${match[4]}`);
}

/** Suggest a sibling file with the same stem or a case-insensitive name match. */
export function suggestSimilarFile(missingPath: string): string | undefined {
  const dir = path.dirname(missingPath);
  const base = path.basename(missingPath);
  const ext = path.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  if (!stem) return undefined;

  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return undefined;
  }

  const lowerBase = base.toLowerCase();
  const lowerStem = stem.toLowerCase();
  let stemMatch: string | undefined;
  for (const name of entries) {
    if (name === base) continue;
    if (name.toLowerCase() === lowerBase) return path.join(dir, name);
    const candidateExt = path.extname(name);
    const candidateStem = candidateExt ? name.slice(0, -candidateExt.length) : name;
    if (!stemMatch && candidateStem.toLowerCase() === lowerStem) stemMatch = path.join(dir, name);
  }
  return stemMatch;
}

export function atomicWriteFile(filePath: string, data: Buffer | string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  let mode: number | undefined;
  try {
    mode = fs.statSync(filePath).mode & 0o777;
  } catch {
    // New file.
  }

  const tempPath = path.join(dir, `.${path.basename(filePath)}.tmp.${crypto.randomBytes(8).toString("hex")}`);
  try {
    fs.writeFileSync(tempPath, data, { flag: "wx", mode: mode ?? 0o644 });
    if (mode !== undefined) {
      try {
        fs.chmodSync(tempPath, mode);
      } catch {
        // Best effort on filesystems without POSIX modes.
      }
    }
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
}

export function looksBinary(buffer: Buffer): boolean {
  if (
    buffer.length >= 2 &&
    ((buffer[0] === 0xff && buffer[1] === 0xfe) || (buffer[0] === 0xfe && buffer[1] === 0xff))
  ) {
    return false;
  }
  return buffer.subarray(0, 8192).includes(0);
}

export function decodeText(buffer: Buffer): string {
  return decodeEditableText(buffer).text;
}

/** Decode a text file and retain the encoding and BOM for subsequent edits. */
export function decodeEditableText(buffer: Buffer): { text: string; encode: (text: string) => Buffer } {
  let encoding: "utf-8" | "utf-16le" | "utf-16be" = "utf-8";
  let bomLength = 0;
  if (buffer[0] === 0xff && buffer[1] === 0xfe) {
    encoding = "utf-16le";
    bomLength = 2;
  } else if (buffer[0] === 0xfe && buffer[1] === 0xff) {
    encoding = "utf-16be";
    bomLength = 2;
  } else if (buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    bomLength = 3;
  }
  let text: string;
  try {
    text = new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(buffer.subarray(bomLength));
  } catch {
    throw new Error(`File is not valid ${encoding.toUpperCase()} text.`);
  }
  const bom = Buffer.from(buffer.subarray(0, bomLength));
  return {
    text,
    encode(updated) {
      const bytes = Buffer.from(updated, encoding === "utf-8" ? "utf8" : "utf16le");
      if (encoding === "utf-16be") bytes.swap16();
      return bom.length ? Buffer.concat([bom, bytes]) : bytes;
    },
  };
}

export function detectImage(
  buffer: Buffer
): { mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp" } | null {
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return { mimeType: "image/png" };
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mimeType: "image/jpeg" };
  }
  if (buffer.length >= 6 && buffer.subarray(0, 6).toString("ascii").startsWith("GIF8")) {
    return { mimeType: "image/gif" };
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { mimeType: "image/webp" };
  }
  return null;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** Number of lines in a string, treating a trailing newline as no extra line. */
export function countLines(text: string): number {
  if (text === "") return 0;
  const normalized = text.endsWith("\n") ? text.slice(0, -1) : text;
  return normalized.split("\n").length;
}

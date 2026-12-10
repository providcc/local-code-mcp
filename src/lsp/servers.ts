import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { expandPathVariables, isWithinPath, type PathPolicy } from "../utils/pathPolicy.js";

const languageIds = new Map(Object.entries({
  ".ts": "typescript", ".mts": "typescript", ".cts": "typescript", ".tsx": "typescriptreact",
  ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "javascriptreact",
  ".py": "python", ".pyi": "python", ".go": "go", ".rs": "rust",
  ".c": "c", ".h": "cpp", ".cc": "cpp", ".cpp": "cpp", ".cxx": "cpp",
  ".hh": "cpp", ".hpp": "cpp", ".hxx": "cpp", ".m": "objective-c", ".mm": "objective-cpp",
  ".rb": "ruby", ".sh": "shellscript", ".bash": "shellscript", ".zsh": "shellscript",
  ".kt": "kotlin", ".kts": "kotlin", ".cs": "csharp", ".yml": "yaml", ".yaml": "yaml",
  ".md": "markdown",
}));

const serverOptions = z.strictObject({
  command: z.array(z.string().min(1)).min(1),
  extensions: z.array(z.string().regex(/^\.[\w+-]+$/)).min(1),
  rootMarkers: z.array(z.string().regex(/^[^/\\\u0000]+$/).refine((name) => name !== "." && name !== "..")).optional(),
  languageId: z.string().min(1).optional(),
  env: z.record(z.string(), z.string()).optional(),
  initialization: z.record(z.string(), z.unknown()).optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
});

export type LspServer = z.infer<typeof serverOptions> & { id: string };

const builtins: LspServer[] = [
  { id: "typescript", command: ["typescript-language-server", "--stdio"],
    extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
    rootMarkers: ["tsconfig.json", "jsconfig.json", "package.json"] },
  { id: "pyright", command: ["pyright-langserver", "--stdio"], extensions: [".py", ".pyi"],
    rootMarkers: ["pyrightconfig.json", "pyproject.toml", "setup.py", "requirements.txt"] },
  { id: "gopls", command: ["gopls", "serve"], extensions: [".go"], rootMarkers: ["go.work", "go.mod"] },
  { id: "rust", command: ["rust-analyzer"], extensions: [".rs"], rootMarkers: ["Cargo.toml"] },
  { id: "clangd", command: ["clangd"], extensions: [".c", ".h", ".cc", ".cpp", ".cxx", ".hh", ".hpp", ".hxx", ".m", ".mm"],
    rootMarkers: [".clangd", "compile_commands.json", "compile_flags.txt", "CMakeLists.txt"] },
];

export function parseLspServers(raw?: string): LspServer[] {
  if (!raw?.trim()) return builtins;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("expected a JSON object of language server configurations.");
  }
  const options = z.record(z.string().max(64).regex(/^[\w-]+$/), z.union([
    serverOptions, z.strictObject({ disabled: z.literal(true) }),
  ])).parse(parsed);
  const configured: LspServer[] = [];
  for (const [id, value] of Object.entries(options)) {
    if ("disabled" in value) continue;
    configured.push({ id, ...value, extensions: value.extensions.map((extension) => extension.toLowerCase()) });
  }
  return [...configured, ...builtins.filter(({ id }) => !Object.hasOwn(options, id))];
}

function findExecutable(command: string, env: NodeJS.ProcessEnv): string | undefined {
  const name = expandPathVariables(command);
  let candidates: string[];
  if (path.isAbsolute(name)) {
    candidates = [name];
  } else {
    if (/[\\/]/.test(name)) return undefined;
    // Do not interpret a relative PATH entry against the project being inspected.
    const searchPath = process.platform === "win32"
      ? Object.entries(env).reverse().find(([key]) => key.toLowerCase() === "path")?.[1]
      : env.PATH;
    const names = process.platform === "win32" && !path.extname(name) ? [name + ".exe", name + ".com"] : [name];
    candidates = (searchPath ?? "").split(path.delimiter).filter((dir) => path.isAbsolute(dir))
      .flatMap((dir) => names.map((file) => path.join(dir, file)));
  }
  for (const candidate of candidates) {
    try {
      if (process.platform === "win32" && !/\.(exe|com)$/i.test(candidate)) continue;
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Try the next installed candidate.
    }
  }
  return undefined;
}

function hasMarker(dir: string, name: string, policy: PathPolicy): boolean {
  const file = path.join(dir, name);
  try {
    return !policy.isDeniedPath(file) && policy.isAllowedPath(fs.realpathSync(file));
  } catch {
    return false;
  }
}

function findWorkspace(file: string, server: LspServer, policy: PathPolicy): string {
  const directories: string[] = [];
  let gitRoot: string | undefined;
  for (let dir = path.dirname(file); policy.isAllowedPath(dir); dir = path.dirname(dir)) {
    directories.push(dir);
    if (hasMarker(dir, ".git", policy)) {
      gitRoot = dir;
      break;
    }
    if (dir === path.dirname(dir)) break;
  }
  for (const marker of server.rootMarkers ?? []) {
    const match = directories.find((dir) => hasMarker(dir, marker, policy));
    if (match) return match;
  }
  return gitRoot ?? directories.find((dir) => dir !== path.parse(dir).root && policy.roots.includes(dir)) ?? path.dirname(file);
}

export interface LspTarget {
  server: LspServer;
  executable: string;
  env: NodeJS.ProcessEnv;
  root: string;
  languageId: string;
}

export function resolveLspTarget(
  file: string,
  explicitRoot: string | undefined,
  servers: LspServer[],
  policy: PathPolicy,
  env: NodeJS.ProcessEnv
): LspTarget {
  if (explicitRoot && (!fs.statSync(explicitRoot).isDirectory() || !isWithinPath(file, explicitRoot))) {
    throw new Error("WorkspaceRoot must be a directory containing FilePath.");
  }
  const extension = path.extname(file).toLowerCase();
  const matching = servers.filter((server) => server.extensions.includes(extension));
  if (matching.length === 0) {
    throw new Error(`No language server configured for ${extension || "files without an extension"}. Set LOCAL_CODE_MCP_LSP_SERVERS to add one.`);
  }
  for (const server of matching) {
    const childEnv = { ...env, ...server.env };
    const executable = findExecutable(server.command[0]!, childEnv);
    if (!executable) continue;
    const root = explicitRoot ?? findWorkspace(file, server, policy);
    if (!policy.isAllowedPath(root)) throw new Error(`LSP workspace is outside the allowed roots: ${root}`);
    return { server, executable, env: childEnv, root, languageId: server.languageId ?? languageIds.get(extension) ?? extension.slice(1) };
  }
  throw new Error(`No installed language server for ${extension}. Expected ${matching.map(({ command }) => command[0]).join(" or ")} on PATH, or configure LOCAL_CODE_MCP_LSP_SERVERS.`);
}

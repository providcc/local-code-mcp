#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const version = process.argv[2]?.replace(/^v/, "");
if (!version) {
  process.stderr.write("usage: node scripts/release-notes.mjs <version>\n");
  process.exit(2);
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const changelog = fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8");
const heading = `## [${version}]`;
const start = changelog.indexOf(heading);
if (start === -1) {
  process.stderr.write(`CHANGELOG.md has no "${heading}" section for ${version}.\n`);
  process.exit(1);
}

const next = changelog.indexOf("\n## [", start + 1);
const section = changelog
  .slice(start, next === -1 ? undefined : next)
  .split("\n")
  .slice(1)
  .join("\n")
  .trim();
if (!section) {
  process.stderr.write(`CHANGELOG.md section ${version} is empty.\n`);
  process.exit(1);
}

const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const repository = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url ?? "";
const base = repository
  .replace(/^git\+/, "")
  .replace(/^github:/, "https://github.com/")
  .replace(/\.git$/, "");
const tag = `v${version}`;
const links = [`**Full changelog:** [CHANGELOG.md](${base}/blob/${tag}/CHANGELOG.md)`];
if (fs.existsSync(path.join(root, "docs/opencode-tool-parity.md"))) {
  links.push(`**Tool parity review:** [docs/opencode-tool-parity.md](${base}/blob/${tag}/docs/opencode-tool-parity.md)`);
}

process.stdout.write(`${section}\n\n${links.join("\n")}\n`);

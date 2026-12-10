function escapeRegExp(char: string): string {
  return char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Convert a shell-style glob to a RegExp.
 * Supports `*`, `?`, `**`, `{a,b}` and character classes `[abc]`.
 * `**` crosses path separators; `*` and `?` do not.
 */
export function globToRegExp(glob: string, options: { caseInsensitive?: boolean } = {}): RegExp {
  let re = "";
  let braceDepth = 0;
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i]!;
    if (char === "*") {
      if (glob[i + 1] === "*") {
        i += 1;
        if (glob[i + 1] === "/") {
          i += 1;
          re += "(?:[^/]+/)*";
        } else {
          re += ".*";
        }
      } else {
        re += "[^/]*";
      }
      continue;
    }
    if (char === "?") {
      re += "[^/]";
      continue;
    }
    if (char === "{") {
      braceDepth += 1;
      re += "(?:";
      continue;
    }
    if (char === "}" && braceDepth > 0) {
      braceDepth -= 1;
      re += ")";
      continue;
    }
    if (char === "," && braceDepth > 0) {
      re += "|";
      continue;
    }
    if (char === "[") {
      const end = glob.indexOf("]", i + 1);
      if (end !== -1) {
        const body = glob.slice(i + 1, end);
        const negated = body.startsWith("!") || body.startsWith("^");
        const inner = negated ? body.slice(1) : body;
        re += `[${negated ? "^" : ""}${inner.replace(/\\/g, "\\\\")}]`;
        i = end;
        continue;
      }
    }
    re += escapeRegExp(char);
  }
  return new RegExp(`^${re}$`, options.caseInsensitive ? "i" : "");
}

export function matchGlob(target: string, glob: string, caseInsensitive = false): boolean {
  return globToRegExp(glob, { caseInsensitive }).test(target);
}

/** True when a glob contains at least one non-wildcard character. */
export function hasLiteralContent(glob: string): boolean {
  return /[^*?\s]/.test(glob.replace(/\{[^}]*\}/g, ""));
}

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** True for loopback / RFC1918 / link-local / unspecified addresses. */
export function isPrivateAddress(address: string): boolean {
  const lower = address.toLowerCase().replace(/^\[|\]$/g, "");
  if (lower === "localhost" || lower.endsWith(".localhost")) return true;
  if (lower === "::1" || lower === "::") return true;
  if (lower.startsWith("fc") || lower.startsWith("fd") || /^fe[89ab][0-9a-f]/.test(lower)) return true;
  if (lower.startsWith("::ffff:")) return isPrivateAddress(lower.slice("::ffff:".length));

  const match = lower.match(IPV4_RE);
  if (match) {
    const [a, b] = [Number(match[1]), Number(match[2])];
    return (
      a === 0 ||
      a === 10 ||
      (a === 100 && b >= 64 && b <= 127) ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  return false;
}

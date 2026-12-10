import dns from "node:dns/promises";
import { BlockList, isIP, type LookupFunction } from "node:net";

const privateRanges = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  privateRanges.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [
  ["::", 96],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const) {
  privateRanges.addSubnet(address, prefix, "ipv6");
}

/** Matches local hostnames and nonpublic IP ranges, including mapped IPv4 addresses. */
export function isPrivateAddress(address: string): boolean {
  const host = address.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  const family = isIP(host);
  return family !== 0 && privateRanges.check(host, family === 4 ? "ipv4" : "ipv6");
}

/** The socket uses the same addresses that this lookup resolves and checks. */
export const lookupPublicAddress: LookupFunction = (hostname, options, callback) => {
  void dns.lookup(hostname, { all: true }).then((addresses) => {
    if (addresses.some(({ address }) => isPrivateAddress(address))) {
      callback(new Error(`Blocked: ${hostname} resolves to a private address.`), "");
      return;
    }
    const family = options.family === "IPv4" ? 4 : options.family === "IPv6" ? 6 : options.family;
    const matches = family ? addresses.filter((entry) => entry.family === family) : addresses;
    const first = matches[0];
    if (!first) {
      callback(new Error(`No usable address for ${hostname}.`), "");
    } else if (options.all) {
      callback(null, matches);
    } else {
      callback(null, first.address, first.family);
    }
  }, (err: NodeJS.ErrnoException) => callback(err, ""));
};

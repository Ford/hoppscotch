import { findMatchingCert } from "@hoppscotch/data";
import { createCookieAgent } from "http-cookie-agent/http";
import https from "node:https";
import tls from "node:tls";

export type ResolvedCertEntry = {
  id: string;
  /** Normalized hostname, or "*" for a catch-all entry */
  hostname: string;
  /** Human-readable origin of the entry, used in error messages */
  source: string;
} & (
  | { kind: "pem"; cert: Buffer; key: Buffer; passphrase?: string }
  | { kind: "pfx"; pfx: Buffer; passphrase?: string }
);

export type MultiCertAgentOptions = https.AgentOptions & {
  entries: readonly ResolvedCertEntry[];
  extraCAs?: readonly Buffer[];
  /**
   * Entry whose credentials are stored in the agent's fixed `options`. axios
   * copies only those options into its tunnelling agent when an HTTP(S) proxy
   * applies, bypassing `createConnection()`, so pinning keeps the certificate
   * correct behind a proxy.
   */
  pinned?: ResolvedCertEntry;
};

/**
 * TLS credentials for an entry. Every credential key is always present so that
 * spreading the result clears credentials of a pinned entry when connecting to
 * a host that does not match it.
 */
export const getCertCredentials = (
  entry?: ResolvedCertEntry
): Pick<tls.ConnectionOptions, "cert" | "key" | "pfx" | "passphrase"> => {
  if (entry?.kind === "pem") {
    return {
      cert: entry.cert,
      key: entry.key,
      pfx: undefined,
      passphrase: entry.passphrase,
    };
  }
  if (entry?.kind === "pfx") {
    return {
      cert: undefined,
      key: undefined,
      pfx: entry.pfx,
      passphrase: entry.passphrase,
    };
  }
  return {
    cert: undefined,
    key: undefined,
    pfx: undefined,
    passphrase: undefined,
  };
};

type HostOptions = {
  servername?: string | null;
  host?: string | null;
  hostname?: string | null;
};

/**
 * Node sets `servername` to "" for IP addresses, so `||` (not `??`) is
 * required to fall back to the host.
 */
const getTargetHost = (options: HostOptions) =>
  options.servername || options.hostname || options.host || "";

/**
 * HTTPS agent that picks a client certificate per TLS connection, based on the
 * target hostname, so redirects to another host get that host's certificate.
 */
export class MultiCertAgent extends https.Agent {
  private readonly entries: readonly ResolvedCertEntry[];

  constructor(options: MultiCertAgentOptions) {
    const { entries, extraCAs = [], pinned, ...agentOptions } = options;

    // Options consumed by wrappers such as `createCookieAgent` are not TLS options
    delete (agentOptions as Record<string, unknown>).cookies;

    super({
      keepAlive: true,
      ...agentOptions,
      ...(extraCAs.length
        ? { ca: [...tls.rootCertificates, ...extraCAs.map(String)] }
        : {}),
      ...(pinned ? getCertCredentials(pinned) : {}),
    });

    this.entries = entries;
  }

  match(options: HostOptions) {
    return findMatchingCert(getTargetHost(options), this.entries);
  }

  createConnection(
    options: tls.ConnectionOptions & HostOptions,
    callback?: (err: Error | null, socket: tls.TLSSocket) => void
  ) {
    const credentials = getCertCredentials(this.match(options));
    // Delegate to https.Agent to keep its TLS session caching
    return (
      https.Agent.prototype as unknown as {
        createConnection: (
          this: https.Agent,
          options: tls.ConnectionOptions,
          callback?: unknown
        ) => tls.TLSSocket;
      }
    ).createConnection.call(this, { ...options, ...credentials }, callback);
  }

  // Keep pooled sockets and TLS sessions separate for each certificate
  getName(options: https.RequestOptions & HostOptions = {}) {
    return `${super.getName(options)}:${this.match(options)?.id ?? "no-cert"}`;
  }
}

export const CookieMultiCertAgent = createCookieAgent(MultiCertAgent);

const getUrlHostname = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return "";
  }
};

/**
 * Returns a function that selects an agent for a request URL. One agent is
 * created (lazily) and reused per matching certificate entry, pinned to that
 * entry so the certificate is still presented behind an HTTP(S) proxy.
 */
export const createAgentSelector = <A>(
  entries: readonly ResolvedCertEntry[],
  factory: (pinned?: ResolvedCertEntry) => A
) => {
  const cache = new Map<string, A>();

  return (url: string): A => {
    const entry = findMatchingCert(getUrlHostname(url), entries);
    const key = entry?.id ?? "";

    let agent = cache.get(key);
    if (!agent) {
      agent = factory(entry);
      cache.set(key, agent);
    }

    return agent;
  };
};

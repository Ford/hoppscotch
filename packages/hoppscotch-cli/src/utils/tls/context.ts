import type { Agent } from "node:https";

import {
  createAgentSelector,
  MultiCertAgent,
  ResolvedCertEntry,
} from "./multi-cert-agent";

/**
 * TLS configuration for a `hopp test` run, created once and passed down to
 * everything that sends HTTP requests.
 */
export type TlsContext = {
  entries: readonly ResolvedCertEntry[];
  extraCAs: readonly Buffer[];
  /** Returns the HTTPS agent to use for a request to `url` */
  agentFor: (url: string) => Agent;
};

export const createTlsContext = (
  entries: readonly ResolvedCertEntry[],
  extraCAs: readonly Buffer[]
): TlsContext => ({
  entries,
  extraCAs,
  agentFor: createAgentSelector(
    entries,
    (pinned) => new MultiCertAgent({ entries, extraCAs, pinned })
  ),
});

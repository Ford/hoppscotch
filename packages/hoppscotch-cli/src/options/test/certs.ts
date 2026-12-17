import {
  CATCH_ALL_CERT_HOSTNAME,
  normalizeCertificateHostname,
} from "@hoppscotch/data";
import { X509Certificate } from "crypto";
import fs from "fs";
import {
  parse as parseJsonc,
  ParseError,
  printParseErrorCode,
} from "jsonc-parser";
import path from "path";
import tls from "tls";
import { z } from "zod";

import { TestCmdOptions } from "../../types/commands";
import { error } from "../../types/errors";
import { createTlsContext, TlsContext } from "../../utils/tls/context";
import { ResolvedCertEntry } from "../../utils/tls/multi-cert-agent";

export type TestCmdCertOptions = Pick<
  TestCmdOptions,
  | "clientCerts"
  | "clientCert"
  | "clientKey"
  | "clientPfx"
  | "clientPassphraseEnv"
  | "clientCertHost"
  | "caCert"
>;

const PemEntrySchema = z
  .object({
    hostname: z.string(),
    kind: z.literal("pem"),
    cert: z.string().min(1),
    key: z.string().min(1),
    passphraseEnv: z.string().min(1).optional(),
  })
  .strict();

const PfxEntrySchema = z
  .object({
    hostname: z.string(),
    kind: z.literal("pfx"),
    pfx: z.string().min(1),
    passphraseEnv: z.string().min(1).optional(),
  })
  .strict();

export const CertConfigSchema = z
  .object({
    ca: z.array(z.string().min(1)).optional(),
    clientCerts: z
      .array(z.discriminatedUnion("kind", [PemEntrySchema, PfxEntrySchema]))
      .default([]),
  })
  .strict();

type CertEntryInput =
  z.infer<typeof PemEntrySchema> | z.infer<typeof PfxEntrySchema>;

const invalidConfig = (data: string) =>
  error({ code: "INVALID_CERT_CONFIG", data });

const readCertFile = (filePath: string): Buffer => {
  try {
    return fs.readFileSync(filePath);
  } catch {
    throw error({ code: "CERT_FILE_NOT_FOUND", path: filePath });
  }
};

const readPassphrase = (envVar?: string): string | undefined => {
  if (!envVar) return undefined;

  const value = process.env[envVar];
  if (value === undefined) {
    throw error({ code: "CERT_PASSPHRASE_MISSING", data: envVar });
  }
  return value;
};

const normalizeHostname = (hostname: string, source: string): string => {
  if (hostname.trim() === CATCH_ALL_CERT_HOSTNAME) {
    return CATCH_ALL_CERT_HOSTNAME;
  }

  const normalized = normalizeCertificateHostname(hostname);
  if (!normalized) {
    throw invalidConfig(
      `${source}: "${hostname}" is not a valid hostname. Use a plain hostname such as "api.example.com" (no scheme, port, path or wildcard), or "*" for all hosts.`
    );
  }
  return normalized;
};

/**
 * Reads an entry's files and checks they form a usable TLS identity, so a
 * wrong passphrase or mismatched key fails before any request is sent.
 */
const resolveEntry = (
  input: CertEntryInput,
  baseDir: string,
  id: string,
  source: string
): ResolvedCertEntry => {
  const hostname = normalizeHostname(input.hostname, source);
  const resolvePath = (p: string) => path.resolve(baseDir, p);

  const entry: ResolvedCertEntry =
    input.kind === "pem"
      ? {
          id,
          source,
          hostname,
          kind: "pem",
          cert: readCertFile(resolvePath(input.cert)),
          key: readCertFile(resolvePath(input.key)),
          passphrase: readPassphrase(input.passphraseEnv),
        }
      : {
          id,
          source,
          hostname,
          kind: "pfx",
          pfx: readCertFile(resolvePath(input.pfx)),
          passphrase: readPassphrase(input.passphraseEnv),
        };

  try {
    tls.createSecureContext(
      entry.kind === "pem"
        ? { cert: entry.cert, key: entry.key, passphrase: entry.passphrase }
        : { pfx: entry.pfx, passphrase: entry.passphrase }
    );
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    throw invalidConfig(
      `${source}: unable to load the client certificate for "${hostname}" (${reason}). Check the files and the passphrase.`
    );
  }

  return entry;
};

const readCA = (filePath: string, source: string): Buffer => {
  const ca = readCertFile(filePath);
  try {
    // createSecureContext silently ignores data that isn't a certificate
    new X509Certificate(ca);
    tls.createSecureContext({ ca });
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    throw invalidConfig(
      `${source}: invalid CA certificate ${filePath} (${reason})`
    );
  }
  return ca;
};

const parseConfigFile = (configPath: string) => {
  const raw = (() => {
    try {
      return fs.readFileSync(configPath, "utf8");
    } catch {
      throw error({ code: "CERT_FILE_NOT_FOUND", path: configPath });
    }
  })();

  const parseErrors: ParseError[] = [];
  const json: unknown = parseJsonc(raw, parseErrors, {
    allowTrailingComma: true,
  });
  if (parseErrors.length) {
    const { error: code, offset } = parseErrors[0];
    throw invalidConfig(
      `${configPath} is not valid JSON (${printParseErrorCode(code)} at offset ${offset})`
    );
  }

  const result = CertConfigSchema.safeParse(json);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw invalidConfig(`${configPath}: ${issues}`);
  }

  return result.data;
};

/**
 * Converts the single-certificate flags into a config entry, or `undefined`
 * if none were supplied.
 */
const getFlagEntry = (
  options: TestCmdCertOptions
): CertEntryInput | undefined => {
  const {
    clientCert,
    clientKey,
    clientPfx,
    clientPassphraseEnv,
    clientCertHost,
  } = options;

  const hasPem = clientCert !== undefined || clientKey !== undefined;

  if (!hasPem && clientPfx === undefined) {
    if (clientCertHost !== undefined || clientPassphraseEnv !== undefined) {
      throw invalidConfig(
        "--client-cert-host and --client-passphrase-env require --client-cert and --client-key, or --client-pfx"
      );
    }
    return undefined;
  }

  if (hasPem && clientPfx !== undefined) {
    throw invalidConfig(
      "Use either --client-cert with --client-key, or --client-pfx, not both"
    );
  }

  const hostname = clientCertHost ?? CATCH_ALL_CERT_HOSTNAME;

  if (clientPfx !== undefined) {
    return {
      kind: "pfx",
      hostname,
      pfx: clientPfx,
      passphraseEnv: clientPassphraseEnv,
    };
  }

  if (!clientCert || !clientKey) {
    throw invalidConfig("--client-cert and --client-key must be used together");
  }

  return {
    kind: "pem",
    hostname,
    cert: clientCert,
    key: clientKey,
    passphraseEnv: clientPassphraseEnv,
  };
};

/**
 * Builds the TLS context from the certificate options. Returns `undefined`
 * when no TLS option is supplied, so the default HTTPS behaviour is unchanged.
 * All files are read and validated up front.
 */
export const loadTlsContext = (
  options: TestCmdCertOptions
): TlsContext | undefined => {
  const entries: ResolvedCertEntry[] = [];
  const extraCAs: Buffer[] = [];

  if (options.clientCerts) {
    const configPath = path.resolve(options.clientCerts);
    const baseDir = path.dirname(configPath);
    const config = parseConfigFile(configPath);

    for (const caPath of config.ca ?? []) {
      extraCAs.push(readCA(path.resolve(baseDir, caPath), configPath));
    }

    config.clientCerts.forEach((input, index) => {
      entries.push(
        resolveEntry(
          input,
          baseDir,
          `cert-${index}`,
          `${configPath} clientCerts[${index}]`
        )
      );
    });
  }

  const flagEntry = getFlagEntry(options);
  if (flagEntry) {
    entries.push(
      resolveEntry(
        flagEntry,
        process.cwd(),
        "cert-flag",
        "--client-cert options"
      )
    );
  }

  for (const caPath of options.caCert ?? []) {
    extraCAs.push(readCA(path.resolve(caPath), "--ca-cert"));
  }

  const seen = new Map<string, string>();
  for (const entry of entries) {
    const existing = seen.get(entry.hostname);
    if (existing) {
      throw invalidConfig(
        `Duplicate certificate hostname "${entry.hostname}" in ${existing} and ${entry.source}`
      );
    }
    seen.set(entry.hostname, entry.source);
  }

  if (!entries.length && !extraCAs.length) {
    return undefined;
  }

  return createTlsContext(entries, extraCAs);
};

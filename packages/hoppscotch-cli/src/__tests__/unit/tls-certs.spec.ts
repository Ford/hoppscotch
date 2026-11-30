import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { loadTlsContext } from "../../options/test/certs";

const CERTS_DIR = path.resolve(__dirname, "fixtures/certs");
const fixture = (name: string) => path.join(CERTS_DIR, name);

let tmpDir: string;

const writeConfig = (config: unknown, name = "certs.json") => {
  const configPath = path.join(tmpDir, name);
  fs.writeFileSync(
    configPath,
    typeof config === "string" ? config : JSON.stringify(config)
  );
  return configPath;
};

const expectCode = (fn: () => unknown, code: string) => {
  try {
    fn();
  } catch (e) {
    expect(e).toMatchObject({ code });
    return e as { code: string; data?: string; path?: string };
  }
  throw new Error(`Expected error with code ${code}`);
};

describe("loadTlsContext", () => {
  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hopp-cli-certs-"));
    for (const file of fs.readdirSync(CERTS_DIR)) {
      fs.copyFileSync(path.join(CERTS_DIR, file), path.join(tmpDir, file));
    }
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns undefined when no TLS option is supplied", () => {
    expect(loadTlsContext({})).toBeUndefined();
  });

  it("loads PEM and PFX entries with paths relative to the config file", () => {
    process.env.HOPP_TEST_PFX_PASS = "secret";
    const configPath = writeConfig(`{
      // JSONC comments are allowed
      "ca": ["ca.crt"],
      "clientCerts": [
        { "hostname": "LOCALHOST", "kind": "pem", "cert": "client-a.crt", "key": "client-a.key" },
        { "hostname": "127.0.0.1", "kind": "pfx", "pfx": "client-b.p12", "passphraseEnv": "HOPP_TEST_PFX_PASS" }
      ]
    }`);

    const ctx = loadTlsContext({ clientCerts: configPath });

    expect(ctx?.extraCAs).toHaveLength(1);
    expect(ctx?.entries).toMatchObject([
      { id: "cert-0", hostname: "localhost", kind: "pem" },
      {
        id: "cert-1",
        hostname: "127.0.0.1",
        kind: "pfx",
        passphrase: "secret",
      },
    ]);
  });

  it("supports a catch-all entry from the single-certificate flags", () => {
    const ctx = loadTlsContext({
      clientCert: fixture("client-a.crt"),
      clientKey: fixture("client-a.key"),
    });

    expect(ctx?.entries).toMatchObject([
      { id: "cert-flag", hostname: "*", kind: "pem" },
    ]);
  });

  it("returns a context with only extra CAs from --ca-cert", () => {
    const ctx = loadTlsContext({ caCert: [fixture("ca.crt")] });

    expect(ctx?.entries).toHaveLength(0);
    expect(ctx?.extraCAs).toHaveLength(1);
  });

  it("fails on a CA file that is not a certificate", () => {
    const notACert = path.join(tmpDir, "not-a-cert.pem");
    fs.writeFileSync(notACert, "this is not a certificate");

    const err = expectCode(
      () => loadTlsContext({ caCert: [notACert] }),
      "INVALID_CERT_CONFIG"
    );
    expect(err.data).toContain("invalid CA certificate");

    expectCode(
      () => loadTlsContext({ caCert: [fixture("client-a.key")] }),
      "INVALID_CERT_CONFIG"
    );
  });

  it("fails on a missing certificate file", () => {
    const err = expectCode(
      () =>
        loadTlsContext({
          clientCert: fixture("missing.crt"),
          clientKey: fixture("client-a.key"),
        }),
      "CERT_FILE_NOT_FOUND"
    );
    expect(err.path).toContain("missing.crt");
  });

  it("fails on a missing config file", () => {
    expectCode(
      () => loadTlsContext({ clientCerts: path.join(tmpDir, "nope.json") }),
      "CERT_FILE_NOT_FOUND"
    );
  });

  it("fails when the passphrase environment variable is not set", () => {
    delete process.env.HOPP_TEST_UNSET_PASS;
    expectCode(
      () =>
        loadTlsContext({
          clientPfx: fixture("client-b.p12"),
          clientPassphraseEnv: "HOPP_TEST_UNSET_PASS",
        }),
      "CERT_PASSPHRASE_MISSING"
    );
  });

  it("fails on a wrong PFX passphrase before any request is sent", () => {
    process.env.HOPP_TEST_WRONG_PASS = "wrong";
    expectCode(
      () =>
        loadTlsContext({
          clientPfx: fixture("client-b.p12"),
          clientPassphraseEnv: "HOPP_TEST_WRONG_PASS",
        }),
      "INVALID_CERT_CONFIG"
    );
  });

  it("fails on a mismatched certificate and key", () => {
    expectCode(
      () =>
        loadTlsContext({
          clientCert: fixture("client-a.crt"),
          clientKey: fixture("client-b.key"),
        }),
      "INVALID_CERT_CONFIG"
    );
  });

  it.each([
    [{ clientCert: fixture("client-a.crt") }],
    [{ clientCertHost: "localhost" }],
    [
      {
        clientCert: fixture("client-a.crt"),
        clientKey: fixture("client-a.key"),
        clientPfx: fixture("client-b.p12"),
      },
    ],
  ])("rejects invalid flag combinations %#", (options) => {
    expectCode(() => loadTlsContext(options), "INVALID_CERT_CONFIG");
  });

  it.each([
    ["https://api.example.com"],
    ["*.example.com"],
    ["api.example.com:8443"],
  ])("rejects invalid hostname %s", (hostname) => {
    const configPath = writeConfig({
      clientCerts: [
        { hostname, kind: "pem", cert: "client-a.crt", key: "client-a.key" },
      ],
    });
    expectCode(
      () => loadTlsContext({ clientCerts: configPath }),
      "INVALID_CERT_CONFIG"
    );
  });

  it("rejects unknown keys and invalid JSON", () => {
    expectCode(
      () =>
        loadTlsContext({
          clientCerts: writeConfig({ clientCerts: [], extra: true }),
        }),
      "INVALID_CERT_CONFIG"
    );
    expectCode(
      () => loadTlsContext({ clientCerts: writeConfig("{ not json") }),
      "INVALID_CERT_CONFIG"
    );
  });

  it("rejects duplicate hostnames across the config file and flags", () => {
    const configPath = writeConfig({
      clientCerts: [
        {
          hostname: "*",
          kind: "pem",
          cert: "client-a.crt",
          key: "client-a.key",
        },
      ],
    });
    const err = expectCode(
      () =>
        loadTlsContext({
          clientCerts: configPath,
          clientCert: fixture("client-a.crt"),
          clientKey: fixture("client-a.key"),
        }),
      "INVALID_CERT_CONFIG"
    );
    expect(err.data).toContain("Duplicate");
  });
});

import fs from "fs";
import https from "https";
import { AddressInfo } from "net";
import os from "os";
import path from "path";
import { TLSSocket } from "tls";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { HoppErrorCode } from "../../../types/errors";
import { getErrorCode, getTestJsonFilePath, runCLI } from "../../utils";

const CERTS_DIR = path.resolve(__dirname, "../../unit/fixtures/certs");
const cert = (name: string) => path.join(CERTS_DIR, name);

describe("hopp test with client certificates", { timeout: 100000 }, () => {
  let server: https.Server;
  let tmpDir: string;
  let envPath: string;

  const COLL_PATH = getTestJsonFilePath("mtls-coll.json", "collection");

  beforeAll(async () => {
    server = https.createServer(
      {
        key: fs.readFileSync(cert("server.key")),
        cert: fs.readFileSync(cert("server.crt")),
        ca: fs.readFileSync(cert("ca.crt")),
        requestCert: true,
        rejectUnauthorized: true,
      },
      (req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            cn: (req.socket as TLSSocket).getPeerCertificate()?.subject?.CN,
          })
        );
      }
    );
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const { port } = server.address() as AddressInfo;

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hopp-cli-mtls-"));
    envPath = path.join(tmpDir, "env.json");
    fs.writeFileSync(
      envPath,
      JSON.stringify({
        name: "mtls-env",
        variables: [
          { key: "baseURL", value: `https://localhost:${port}`, secret: false },
        ],
      })
    );
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("Succeeds with --client-cert/--client-key and --ca-cert", async () => {
    const args = `test ${COLL_PATH} --env ${envPath} --client-cert ${cert("client-a.crt")} --client-key ${cert("client-a.key")} --client-cert-host localhost --ca-cert ${cert("ca.crt")}`;
    const { error, stdout } = await runCLI(args);

    expect(stdout).toContain("Presents the client certificate");
    expect(error).toBeNull();
  });

  test("Succeeds with a --client-certs config file", async () => {
    const configPath = path.join(tmpDir, "certs.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        ca: [cert("ca.crt")],
        clientCerts: [
          {
            hostname: "localhost",
            kind: "pem",
            cert: cert("client-a.crt"),
            key: cert("client-a.key"),
          },
        ],
      })
    );

    const { error } = await runCLI(
      `test ${COLL_PATH} --env ${envPath} --client-certs ${configPath}`
    );
    expect(error).toBeNull();
  });

  test("Fails with a clear message when no client certificate is presented", async () => {
    const args = `test ${COLL_PATH} --env ${envPath} --ca-cert ${cert("ca.crt")}`;
    const { error, stdout, stderr } = await runCLI(args);

    expect(error).not.toBeNull();
    expect(`${stdout}${stderr}`).toContain("client certificate");
  });

  test("Errors with the code `CERT_FILE_NOT_FOUND` for a missing certificate file", async () => {
    const args = `test ${COLL_PATH} --client-cert missing.crt --client-key missing.key`;
    const { stderr } = await runCLI(args);

    expect(getErrorCode(stderr)).toBe<HoppErrorCode>("CERT_FILE_NOT_FOUND");
  });

  test("Errors with the code `INVALID_CERT_CONFIG` for incomplete PEM flags", async () => {
    const args = `test ${COLL_PATH} --client-cert ${cert("client-a.crt")}`;
    const { stderr } = await runCLI(args);

    expect(getErrorCode(stderr)).toBe<HoppErrorCode>("INVALID_CERT_CONFIG");
  });
});

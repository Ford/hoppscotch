import axios from "axios";
import fs from "fs";
import http from "http";
import https from "https";
import net from "net";
import { AddressInfo } from "net";
import path from "path";
import { TLSSocket } from "tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { loadTlsContext } from "../../options/test/certs";
import { fetchInitialDigestAuthInfo } from "../../utils/auth/digest";
import { createHoppFetchHook } from "../../utils/hopp-fetch";
import { requestRunner } from "../../utils/request";
import { TlsContext } from "../../utils/tls/context";
import {
  createAgentSelector,
  MultiCertAgent,
  ResolvedCertEntry,
} from "../../utils/tls/multi-cert-agent";

const CERTS_DIR = path.resolve(__dirname, "fixtures/certs");
const fixture = (name: string) => path.join(CERTS_DIR, name);
const read = (name: string) => fs.readFileSync(fixture(name));

let server: https.Server;
let proxy: http.Server;
let port: number;
let proxyPort: number;
let proxyConnects = 0;
const tunnelSockets = new Set<{ destroy: () => void }>();

const peerCN = (req: http.IncomingMessage) =>
  (req.socket as TLSSocket).getPeerCertificate()?.subject?.CN ?? null;

// Hostname-specific certificates: client-a for localhost, client-b (PFX) for 127.0.0.1
const createContext = (): TlsContext => {
  const configPath = path.join(CERTS_DIR, "..", "certs.test.json");
  process.env.HOPP_TEST_INTEGRATION_PASS = "secret";
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      ca: ["certs/ca.crt"],
      clientCerts: [
        {
          hostname: "localhost",
          kind: "pem",
          cert: "certs/client-a.crt",
          key: "certs/client-a.key",
        },
        {
          hostname: "127.0.0.1",
          kind: "pfx",
          pfx: "certs/client-b.p12",
          passphraseEnv: "HOPP_TEST_INTEGRATION_PASS",
        },
      ],
    })
  );
  try {
    return loadTlsContext({ clientCerts: configPath })!;
  } finally {
    fs.rmSync(configPath);
  }
};

describe("mutual TLS", () => {
  let tls: TlsContext;

  beforeAll(async () => {
    server = https.createServer(
      {
        key: read("server.key"),
        cert: read("server.crt"),
        ca: read("ca.crt"),
        requestCert: true,
        rejectUnauthorized: true,
      },
      (req, res) => {
        const url = new URL(req.url ?? "/", "https://localhost");

        if (url.pathname === "/redirect") {
          res.writeHead(302, {
            location: `https://127.0.0.1:${port}/`,
          });
          return res.end();
        }
        if (url.pathname === "/set-cookie") {
          res.writeHead(200, { "set-cookie": "session=abc; Path=/" });
          return res.end("{}");
        }
        if (url.pathname === "/digest") {
          res.writeHead(401, {
            "www-authenticate":
              'Digest realm="test", nonce="n0nce", qop="auth"',
          });
          return res.end();
        }

        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            cn: peerCN(req),
            cookie: req.headers.cookie ?? null,
          })
        );
      }
    );
    await new Promise<void>((resolve) => server.listen(0, resolve));
    port = (server.address() as AddressInfo).port;

    // Minimal HTTP CONNECT proxy
    proxy = http.createServer();
    proxy.on("connect", (req, clientSocket, head) => {
      proxyConnects++;
      tunnelSockets.add(clientSocket);
      const [host, targetPort] = (req.url ?? "").split(":");
      const upstream = net.connect(Number(targetPort), host, () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstream.destroy());
    });
    await new Promise<void>((resolve) => proxy.listen(0, resolve));
    proxyPort = (proxy.address() as AddressInfo).port;

    tls = createContext();
  });

  afterAll(async () => {
    tunnelSockets.forEach((socket) => socket.destroy());
    server.closeAllConnections();
    proxy.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => proxy.close(resolve));
  });

  it("presents the PEM certificate matching the hostname", async () => {
    const res = await axios.get(`https://localhost:${port}/`, {
      httpsAgent: tls.agentFor(`https://localhost:${port}/`),
    });
    expect(res.data.cn).toBe("client-a");
  });

  it("presents the PFX certificate for an IP host", async () => {
    const res = await axios.get(`https://127.0.0.1:${port}/`, {
      httpsAgent: tls.agentFor(`https://127.0.0.1:${port}/`),
    });
    expect(res.data.cn).toBe("client-b");
  });

  it("re-selects the certificate when a redirect changes host", async () => {
    const url = `https://localhost:${port}/redirect`;
    const res = await axios.get(url, { httpsAgent: tls.agentFor(url) });
    expect(res.data.cn).toBe("client-b");
  });

  it("presents the pinned certificate through an HTTP proxy", async () => {
    const before = proxyConnects;
    const url = `https://localhost:${port}/`;
    const res = await axios.get(url, {
      httpsAgent: tls.agentFor(url),
      proxy: { protocol: "http", host: "127.0.0.1", port: proxyPort },
    });
    expect(proxyConnects).toBe(before + 1);
    expect(res.data.cn).toBe("client-a");
  });

  it("reuses one agent per matching certificate", () => {
    expect(tls.agentFor("https://localhost/a")).toBe(
      tls.agentFor("https://LOCALHOST:1/b")
    );
    expect(tls.agentFor("https://localhost/")).not.toBe(
      tls.agentFor("https://127.0.0.1/")
    );
  });

  it("keeps connections for different certificates in separate pools", () => {
    const agent = tls.agentFor("https://localhost/") as MultiCertAgent;
    expect(agent.getName({ host: "localhost", port: 443 })).not.toBe(
      agent.getName({ host: "127.0.0.1", port: 443 })
    );
    // Node passes an empty servername for IP addresses
    expect(agent.match({ servername: "", host: "127.0.0.1" })?.id).toBe(
      "cert-1"
    );
  });

  it("does not present a certificate to unmatched hosts", () => {
    const selector = createAgentSelector(
      tls.entries.filter((e) => e.hostname === "localhost"),
      (pinned?: ResolvedCertEntry) => pinned?.id ?? "none"
    );
    expect(selector("https://example.com")).toBe("none");
  });

  it("requestRunner uses the context and reports TLS rejections clearly", async () => {
    const ok = await requestRunner(
      { url: `https://localhost:${port}/`, method: "GET" },
      tls
    )();
    expect(ok).toSubsetEqualRight({ status: 200 });

    const noCert = loadTlsContext({ caCert: [fixture("ca.crt")] });
    const rejected = await requestRunner(
      { url: `https://localhost:${port}/`, method: "GET" },
      noCert
    )();
    expect(rejected).toBeLeft();
    if (rejected._tag === "Left") {
      expect(rejected.left.code).toBe("REQUEST_ERROR");
      expect(String((rejected.left as { data: Error }).data.message)).toMatch(
        /client certificate/
      );
    }
  });

  it("reports untrusted server certificates clearly", async () => {
    const res = await requestRunner(
      { url: `https://localhost:${port}/`, method: "GET" },
      undefined
    )();
    expect(res).toBeLeft();
    if (res._tag === "Left") {
      expect(String((res.left as { data: Error }).data.message)).toMatch(
        /Unable to verify the server certificate/
      );
    }
  });

  it("hopp.fetch presents certificates and keeps cookies", async () => {
    const hoppFetch = createHoppFetchHook(tls);

    await hoppFetch(`https://localhost:${port}/set-cookie`);
    const res = await hoppFetch(`https://localhost:${port}/`);
    const body = JSON.parse(await res.text());

    expect(body).toEqual({ cn: "client-a", cookie: "session=abc" });
  });

  it("digest auth's initial request presents the certificate", async () => {
    const info = await fetchInitialDigestAuthInfo(
      `https://localhost:${port}/digest`,
      "GET",
      false,
      tls
    );
    expect(info).toMatchObject({ realm: "test", nonce: "n0nce" });
  });
});

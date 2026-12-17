import {
  CATCH_ALL_CERT_HOSTNAME,
  findMatchingCert,
  normalizeCertificateHostname,
} from "@hoppscotch/data";
import { describe, expect, it } from "vitest";

const entries = [
  { hostname: CATCH_ALL_CERT_HOSTNAME, id: "all" },
  { hostname: "example.com", id: "root" },
  { hostname: "api.example.com", id: "api" },
  { hostname: "10.0.0.5", id: "ip" },
];

describe("findMatchingCert", () => {
  it.each([
    ["api.example.com", "api"],
    ["v2.api.example.com", "api"],
    ["EXAMPLE.com.", "root"],
    ["www.example.com", "root"],
    ["10.0.0.5", "ip"],
    ["other.org", "all"],
    ["badexample.com", "all"],
  ])("selects the right entry for %s", (host, id) => {
    expect(findMatchingCert(host, entries)?.id).toBe(id);
  });

  it("returns undefined when nothing matches and there is no catch-all", () => {
    expect(findMatchingCert("other.org", entries.slice(1))).toBeUndefined();
  });

  it("does not treat '*' as a normal hostname", () => {
    expect(normalizeCertificateHostname("*")).toBeUndefined();
  });
});

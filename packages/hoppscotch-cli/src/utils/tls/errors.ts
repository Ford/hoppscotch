const CLIENT_CERT_HINT =
  "The server may require a client certificate (configure one with --client-certs or --client-cert/--client-key/--client-pfx), or rejected the one presented.";

const CA_HINT =
  'If the server uses a private CA, trust it with --ca-cert or the "ca" list in the --client-certs file.';

const CLIENT_CERT_REJECTION_CODES = new Set([
  "ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED",
  "ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE",
  "ERR_SSL_SSLV3_ALERT_BAD_CERTIFICATE",
  "ERR_SSL_SSLV3_ALERT_CERTIFICATE_UNKNOWN",
  "ERR_SSL_TLSV1_ALERT_UNKNOWN_CA",
  "ERR_SSL_TLSV1_ALERT_ACCESS_DENIED",
  "ERR_SSL_SSLV3_ALERT_CERTIFICATE_EXPIRED",
  "ERR_SSL_SSLV3_ALERT_CERTIFICATE_REVOKED",
]);

const SERVER_VERIFICATION_CODES = new Set([
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
]);

/**
 * Returns a clearer message for TLS failures, or `undefined` if the error is
 * not TLS-related. Never includes certificate contents or passphrases.
 */
export const describeTlsError = (e: unknown): string | undefined => {
  if (!e || typeof e !== "object") return undefined;

  const { code, message } = e as { code?: unknown; message?: unknown };
  if (typeof code !== "string") return undefined;

  const detail = typeof message === "string" && message ? `: ${message}` : "";

  if (CLIENT_CERT_REJECTION_CODES.has(code)) {
    return `TLS handshake rejected by the server (${code}). ${CLIENT_CERT_HINT}`;
  }
  if (SERVER_VERIFICATION_CODES.has(code)) {
    return `Unable to verify the server certificate (${code}). ${CA_HINT}`;
  }
  if (code === "CERT_HAS_EXPIRED") {
    return `The server certificate has expired (${code}).`;
  }
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID") {
    return `The server certificate does not match the requested hostname (${code})${detail}`;
  }
  if (code.startsWith("ERR_SSL_") || code === "EPROTO") {
    return `TLS error (${code})${detail}`;
  }

  return undefined;
};

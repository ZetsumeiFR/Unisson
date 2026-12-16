export const LOCAL_AGENT_ORIGIN = "http://127.0.0.1:9863";
const LOCAL_AGENT_WS_ORIGIN = "ws://127.0.0.1:9863";
const BRIDGE_WINDOWS = ["main", "status"] as const;
const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const IPV4_LITERAL = /^\d{1,3}(?:\.\d{1,3}){3}$/u;
const IPV6_LITERAL = /^\[[0-9a-f:]+\]$/u;
const MAX_IPV4_OCTET = 255;
const MAX_DNS_NAME_LENGTH = 253;
const MAX_PORT = 65_535;

const invalidServerUrl = (
  serverUrl: string,
  reason: string,
  cause?: unknown
): Error =>
  new Error(`UNISSON_SERVER_URL "${serverUrl}" is invalid: ${reason}`, {
    cause,
  });

const parseServerUrl = (serverUrl: string): URL => {
  try {
    return new URL(serverUrl);
  } catch (error) {
    throw invalidServerUrl(serverUrl, "not an absolute URL", error);
  }
};

const isIpv4Literal = (hostname: string): boolean =>
  IPV4_LITERAL.test(hostname) &&
  hostname.split(".").every((octet) => Number(octet) <= MAX_IPV4_OCTET);

const isDnsName = (hostname: string): boolean =>
  hostname.length <= MAX_DNS_NAME_LENGTH &&
  hostname.split(".").every((label) => DNS_LABEL.test(label));

// Checked on the URL parser's normalized hostname (percent-decoded, IDNA-mapped,
// punycoded), which is exactly what gets emitted.
const isConcreteHost = (hostname: string): boolean =>
  isIpv4Literal(hostname) || IPV6_LITERAL.test(hostname) || isDnsName(hostname);

const isValidPort = (port: string): boolean => {
  if (port === "") {
    return true;
  }
  const value = Number(port);
  return Number.isInteger(value) && value >= 1 && value <= MAX_PORT;
};

// The origin is baked into the CSP and the HTTP scope, so it must name exactly
// one host: no wildcard, no credentials and nothing beyond the origin itself.
// The returned origin is rebuilt only from the validated parsed components.
export const serverOrigin = (serverUrl: string): string => {
  const url = parseServerUrl(serverUrl);
  const { protocol, hostname, port } = url;
  if (!ALLOWED_PROTOCOLS.has(protocol)) {
    throw invalidServerUrl(serverUrl, "protocol must be http or https");
  }
  if (!isConcreteHost(hostname)) {
    throw invalidServerUrl(serverUrl, "host must be a single concrete host");
  }
  if (!isValidPort(port)) {
    throw invalidServerUrl(serverUrl, "port must be between 1 and 65535");
  }
  if (url.username !== "" || url.password !== "") {
    throw invalidServerUrl(serverUrl, "credentials are not allowed");
  }
  const hasExtraParts =
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== "" ||
    serverUrl.includes("?") ||
    serverUrl.includes("#");
  if (hasExtraParts) {
    throw invalidServerUrl(
      serverUrl,
      "only an origin is allowed (no path, query or fragment)"
    );
  }
  return port === ""
    ? `${protocol}//${hostname}`
    : `${protocol}//${hostname}:${port}`;
};

export const buildCsp = (origin: string): string =>
  [
    "default-src 'self'",
    `connect-src 'self' ${origin} ${LOCAL_AGENT_ORIGIN} ${LOCAL_AGENT_WS_ORIGIN}`,
  ].join("; ");

// Merged by the Tauri CLI (--config) over src-tauri/tauri.conf.json so the
// server origin is fixed at build time in both the CSP and the HTTP scope.
export const buildTauriConfigOverride = (serverUrl: string) => {
  const origin = serverOrigin(serverUrl);
  return {
    app: {
      security: {
        csp: buildCsp(origin),
        capabilities: [
          "default",
          {
            identifier: "server-http",
            description: "HTTP access to the configured Unisson server",
            windows: [...BRIDGE_WINDOWS],
            permissions: [
              {
                identifier: "http:default",
                allow: [{ url: `${origin}/*` }],
              },
            ],
          },
          {
            identifier: "pairing-browser",
            windows: ["main"],
            permissions: [
              {
                identifier: "opener:allow-open-url",
                allow: [{ url: `${origin}/appairage*` }],
              },
            ],
          },
          "session",
        ],
      },
    },
  };
};

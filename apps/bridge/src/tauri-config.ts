export const LOCAL_AGENT_ORIGIN = "http://127.0.0.1:9863";
const LOCAL_AGENT_WS_ORIGIN = "ws://127.0.0.1:9863";
const BRIDGE_WINDOWS = ["main", "status"] as const;
const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);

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

// The origin is baked into the CSP and the HTTP scope, so it must name exactly
// one host: no wildcard, no credentials and nothing beyond the origin itself.
export const serverOrigin = (serverUrl: string): string => {
  const url = parseServerUrl(serverUrl);
  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    throw invalidServerUrl(serverUrl, "protocol must be http or https");
  }
  if (url.hostname === "" || serverUrl.includes("*")) {
    throw invalidServerUrl(serverUrl, "host must be a single concrete host");
  }
  if (url.username !== "" || url.password !== "") {
    throw invalidServerUrl(serverUrl, "credentials are not allowed");
  }
  const hasExtraParts =
    url.pathname !== "/" || serverUrl.includes("?") || serverUrl.includes("#");
  if (hasExtraParts) {
    throw invalidServerUrl(
      serverUrl,
      "only an origin is allowed (no path, query or fragment)"
    );
  }
  return url.origin;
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
        ],
      },
    },
  };
};

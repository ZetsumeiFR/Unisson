export const LOCAL_AGENT_ORIGIN = "http://127.0.0.1:9863";
const LOCAL_AGENT_WS_ORIGIN = "ws://127.0.0.1:9863";
const BRIDGE_WINDOWS = ["main", "status"] as const;
const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);

export const serverOrigin = (serverUrl: string): string => {
  const url = new URL(serverUrl);
  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    throw new Error(
      `UNISSON_SERVER_URL must use http or https, received "${url.protocol}"`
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

import { describe, expect, test } from "bun:test";
import { buildTauriConfigOverride, serverOrigin } from "./tauri-config";

describe("buildTauriConfigOverride", () => {
  test("injects the server origin into the CSP and HTTP scope", () => {
    const override = buildTauriConfigOverride("https://unisson.example/app/");
    const { csp, capabilities } = override.app.security;
    expect(csp).toBe(
      "default-src 'self'; connect-src 'self' https://unisson.example http://127.0.0.1:9863 ws://127.0.0.1:9863"
    );
    expect(capabilities[0]).toBe("default");
    expect(capabilities[1]).toMatchObject({
      identifier: "server-http",
      windows: ["main", "status"],
      permissions: [
        {
          identifier: "http:default",
          allow: [{ url: "https://unisson.example/*" }],
        },
      ],
    });
  });

  test("rejects non-http server URLs", () => {
    expect(() => serverOrigin("ftp://unisson.example")).toThrow(
      "UNISSON_SERVER_URL must use http or https"
    );
    expect(() => serverOrigin("not a url")).toThrow();
  });
});

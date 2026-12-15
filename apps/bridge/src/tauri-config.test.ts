import { describe, expect, test } from "bun:test";
import capability from "../src-tauri/capabilities/default.json";
import tauriConf from "../src-tauri/tauri.conf.json";
import { buildTauriConfigOverride, serverOrigin } from "./tauri-config";

describe("serverOrigin", () => {
  test.each([
    ["https://unisson.example", "https://unisson.example"],
    ["https://unisson.example/", "https://unisson.example"],
    ["http://127.0.0.1:3000", "http://127.0.0.1:3000"],
    ["HTTPS://Unisson.Example:443/", "https://unisson.example"],
  ])("accepts the single origin %s", (input, origin) => {
    expect(serverOrigin(input)).toBe(origin);
  });

  test.each([
    ["https://*.example.test", "single concrete host"],
    ["https://unisson.*", "single concrete host"],
    ["https://user:secret@unisson.example", "credentials are not allowed"],
    ["https://user@unisson.example", "credentials are not allowed"],
    ["https://unisson.example/app/", "only an origin is allowed"],
    ["https://unisson.example?x=1", "only an origin is allowed"],
    ["https://unisson.example/#top", "only an origin is allowed"],
    ["ftp://unisson.example", "protocol must be http or https"],
    ["file:///C:/unisson", "protocol must be http or https"],
    ["not a url", "not an absolute URL"],
  ])("rejects %s", (input, reason) => {
    expect(() => serverOrigin(input)).toThrow(reason);
  });
});

describe("buildTauriConfigOverride", () => {
  test("injects the normalized origin into the CSP and HTTP scope", () => {
    const { csp, capabilities } = buildTauriConfigOverride(
      "https://Unisson.Example/"
    ).app.security;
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

  test("fails before producing an override for a wildcard host", () => {
    expect(() => buildTauriConfigOverride("https://*.example.test")).toThrow(
      "single concrete host"
    );
  });
});

describe("plain tauri build (no override)", () => {
  test("only reaches the local agent", () => {
    expect(tauriConf.app.security.csp).toBe(
      "default-src 'self'; connect-src 'self' http://127.0.0.1:9863 ws://127.0.0.1:9863"
    );
    const httpUrls = capability.permissions.flatMap((permission) =>
      typeof permission === "string"
        ? []
        : permission.allow.map(({ url }) => url)
    );
    expect(httpUrls).toEqual(["http://127.0.0.1:9863/*"]);
  });
});

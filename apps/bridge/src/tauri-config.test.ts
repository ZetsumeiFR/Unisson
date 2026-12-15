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
    ["https://unisson.example:8443", "https://unisson.example:8443"],
    ["https://bücher.example", "https://xn--bcher-kva.example"],
    ["https://xn--bcher-kva.example", "https://xn--bcher-kva.example"],
    ["http://[::1]:3000", "http://[::1]:3000"],
    ["https://unisson%2eexample", "https://unisson.example"],
    ["http://localhost:3000", "http://localhost:3000"],
  ])("accepts the single origin %s", (input, origin) => {
    expect(serverOrigin(input)).toBe(origin);
  });

  test.each([
    ["https://*.example.test", "single concrete host"],
    ["https://unisson.*", "single concrete host"],
    ["https://%2A.example.test", "single concrete host"],
    ["https://%2a.example.test", "single concrete host"],
    ["https://\uFF0A.example.test", "single concrete host"],
    ["https://unisson%25.example", "not an absolute URL"],
    ["https://-unisson.example", "single concrete host"],
    ["https://unisson.example.", "single concrete host"],
    ["https://unisson_app.example", "single concrete host"],
    ["https://unisson.example:0", "port must be between 1 and 65535"],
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

const PROPERTY_SEED = 27;
const PROPERTY_RUNS = 5000;
const LCG_MULTIPLIER = 1_103_515_245;
const LCG_INCREMENT = 12_345;
const LCG_MODULUS = 2 ** 31;
const MAX_RANDOM_HOST_LENGTH = 12;
const FORBIDDEN_IN_POLICY = /[*%\s]/u;
const SCOPE_URL = /"url":"(?<url>[^"]+)"/u;
const CSP_ORIGIN_INDEX = 4;
const HOST_ALPHABET = [
  ..."abcxyz019.-_:[]@/?#",
  "*",
  "%2A",
  "%2a",
  "%2e",
  "%20",
  "%25",
  "\uFF0A",
  "\uFF0E",
  "ü",
  " ",
  "\t",
  "\u3002",
];

// Deterministic generator: the same inputs on every run.
const createRandom = (seed: number) => {
  let state = seed;
  return (limit: number): number => {
    state = (state * LCG_MULTIPLIER + LCG_INCREMENT) % LCG_MODULUS;
    return state % limit;
  };
};

describe("emitted policy for any accepted input", () => {
  test("never contains '*', '%' or whitespace in the origin", () => {
    const random = createRandom(PROPERTY_SEED);
    let accepted = 0;
    for (let run = 0; run < PROPERTY_RUNS; run += 1) {
      const length = 1 + random(MAX_RANDOM_HOST_LENGTH);
      const host = Array.from(
        { length },
        () => HOST_ALPHABET[random(HOST_ALPHABET.length)]
      ).join("");
      const scheme = random(2) === 0 ? "http" : "https";
      let override: ReturnType<typeof buildTauriConfigOverride>;
      try {
        override = buildTauriConfigOverride(`${scheme}://${host}`);
      } catch {
        continue;
      }
      accepted += 1;
      const { csp, capabilities } = override.app.security;
      const origin = csp.split(" ")[CSP_ORIGIN_INDEX] ?? "";
      const scopeUrl =
        SCOPE_URL.exec(JSON.stringify(capabilities[1]))?.groups?.url ?? "";
      expect(origin).toStartWith(`${scheme}://`);
      expect(origin).not.toMatch(FORBIDDEN_IN_POLICY);
      expect(scopeUrl).toBe(`${origin}/*`);
    }
    expect(accepted).toBeGreaterThan(0);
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

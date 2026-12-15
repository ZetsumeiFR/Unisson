import { expect, test } from "bun:test";

import { createAppleDeveloperToken } from "./apple-token";

const origin = "https://music.example.test";
const nowSec = 1_800_000_000;
const pair = await crypto.subtle.generateKey(
  { name: "ECDSA", namedCurve: "P-256" },
  true,
  ["sign", "verify"]
);
const der = await crypto.subtle.exportKey("pkcs8", pair.privateKey);
const keyBody = Buffer.from(der).toString("base64");
const credentials = {
  teamId: "TEAM123456",
  keyId: "KEY1234567",
  privateKeyBase64: btoa(
    `-----BEGIN PRIVATE KEY-----\n${keyBody}\n-----END PRIVATE KEY-----\n`
  ),
};

const decode = (segment: string) =>
  JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));

test.each([
  ["server", {}, 2_592_000, {}],
  ["browser", { origin }, 86_400, { origin: [origin] }],
] as const)(
  "%s JWT has scoped claims and a valid ES256 signature",
  async (_, scope, lifetime, claims) => {
    const token = await createAppleDeveloperToken({
      ...credentials,
      ...scope,
      nowSec,
    });
    const [header = "", payload = "", signature = ""] = token.split(".");
    expect(decode(header)).toEqual({ alg: "ES256", kid: "KEY1234567" });
    expect(decode(payload)).toEqual({
      iss: "TEAM123456",
      iat: nowSec,
      exp: nowSec + lifetime,
      ...claims,
    });
    expect(
      await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        pair.publicKey,
        Buffer.from(signature, "base64url"),
        new TextEncoder().encode(`${header}.${payload}`)
      )
    ).toBe(true);
  }
);

test("browser token refreshes at 90% and never crosses origins", async () => {
  const request = { ...credentials, origin, nowSec };
  const first = await createAppleDeveloperToken(request);
  expect(
    await createAppleDeveloperToken({ ...request, nowSec: nowSec + 77_759 })
  ).toBe(first);
  const next = await createAppleDeveloperToken({
    ...request,
    nowSec: nowSec + 77_760,
  });
  expect(decode(next.split(".")[1] ?? "").iat).toBe(nowSec + 77_760);
  const other = await createAppleDeveloperToken({
    ...request,
    origin: "https://other.example.test",
    nowSec: nowSec + 77_760,
  });
  expect(decode(other.split(".")[1] ?? "").origin).toEqual([
    "https://other.example.test",
  ]);
});

test("a cached token does not mask an invalid replacement key", async () => {
  await createAppleDeveloperToken({ ...credentials, nowSec });
  await expect(
    createAppleDeveloperToken({
      ...credentials,
      nowSec,
      privateKeyBase64: "%%%invalid%%%",
    })
  ).rejects.toThrow();
});

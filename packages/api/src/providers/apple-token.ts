export interface AppleCredentials {
  readonly keyId: string;
  readonly privateKeyBase64: string;
  readonly teamId: string;
}

type TokenRequest = AppleCredentials & {
  readonly nowSec: number;
  readonly origin?: string;
};

const daySec = 86_400;
const pem =
  /^-----BEGIN PRIVATE KEY-----\s+(?<body>[\s\S]+?)\s+-----END PRIVATE KEY-----$/u;

// Apple distributes PEM .p8 files. Also accept already decoded PKCS#8 DER.
const signingKey = (base64: string) => {
  const bytes = atob(base64);
  const body = pem.exec(bytes.trim())?.groups?.body;
  return crypto.subtle.importKey(
    "pkcs8",
    Uint8Array.from(body ? atob(body) : bytes, (char) => char.charCodeAt(0)),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );
};

const encode = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

// One slot per variant bounds retention even when origins or keys change.
const cache = new Map<
  "server" | "browser",
  { readonly request: TokenRequest; readonly token: string }
>();

export const createAppleDeveloperToken = async (request: TokenRequest) => {
  const { teamId, keyId, privateKeyBase64, origin, nowSec } = request;
  const variant = origin === undefined ? "server" : "browser";
  const lifetime = variant === "server" ? 30 * daySec : daySec;
  const cached = cache.get(variant);
  if (
    cached &&
    cached.request.teamId === teamId &&
    cached.request.keyId === keyId &&
    cached.request.privateKeyBase64 === privateKeyBase64 &&
    cached.request.origin === origin &&
    nowSec >= cached.request.nowSec &&
    nowSec < cached.request.nowSec + lifetime * 0.9
  ) {
    return cached.token;
  }
  const header = encode({ alg: "ES256", kid: keyId });
  const payload = encode({
    iss: teamId,
    iat: nowSec,
    exp: nowSec + lifetime,
    ...(origin === undefined ? {} : { origin: [origin] }),
  });
  const input = `${header}.${payload}`;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    await signingKey(privateKeyBase64),
    new TextEncoder().encode(input)
  );
  const token = `${input}.${Buffer.from(signature).toString("base64url")}`;
  cache.set(variant, { request: { ...request }, token });
  return token;
};

// GitHub App authentication: an RS256 JWT signed with the App's private key, using WebCrypto
// (available in Cloudflare Workers and Node 20+). GitHub hands out PKCS#1 keys
// ("BEGIN RSA PRIVATE KEY"); WebCrypto needs PKCS#8, so a PKCS#1 key is wrapped first.

function pemToDer(pem) {
  const b64 = pem.replace(/-----(BEGIN|END)[^-]+-----/g, "").replace(/\s+/g, "");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function derLength(n) {
  if (n < 0x80) return [n];
  const bytes = [];
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return [0x80 | bytes.length, ...bytes];
}

const tlv = (tag, body) => new Uint8Array([tag, ...derLength(body.length), ...body]);

/** Wraps a PKCS#1 RSAPrivateKey in a PKCS#8 PrivateKeyInfo. */
export function pkcs1ToPkcs8(pkcs1) {
  const version = new Uint8Array([0x02, 0x01, 0x00]);
  // AlgorithmIdentifier: rsaEncryption (1.2.840.113549.1.1.1), NULL parameters.
  const algorithm = new Uint8Array([
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
  ]);
  const key = tlv(0x04, pkcs1);
  return tlv(0x30, new Uint8Array([...version, ...algorithm, ...key]));
}

/** Imports a PEM private key (PKCS#1 or PKCS#8) for RS256 signing. */
export async function importPrivateKey(pem) {
  const der = pemToDer(pem);
  const pkcs8 = pem.includes("BEGIN RSA PRIVATE KEY") ? pkcs1ToPkcs8(der) : der;
  return crypto.subtle.importKey("pkcs8", pkcs8, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
    "sign",
  ]);
}

const b64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const b64urlJson = (obj) => b64url(new TextEncoder().encode(JSON.stringify(obj)));

/** A JWT for the GitHub App, valid for 9 minutes (backdated 60 s for clock drift). */
export async function appJwt(appId, pem, nowSeconds = Math.floor(Date.now() / 1000)) {
  const key = await importPrivateKey(pem);
  const head = b64urlJson({ alg: "RS256", typ: "JWT" });
  const body = b64urlJson({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: String(appId) });
  const data = new TextEncoder().encode(`${head}.${body}`);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, data);
  return `${head}.${body}.${b64url(sig)}`;
}

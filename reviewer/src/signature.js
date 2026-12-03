// Verifies GitHub's X-Hub-Signature-256 header (HMAC-SHA256 of the raw body with the webhook secret).
// crypto.subtle.verify compares in constant time.

const enc = new TextEncoder();

function hexToBytes(hex) {
  if (!/^[0-9a-f]{64}$/i.test(hex)) return null;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** True only when `header` is "sha256=<hex>" and matches the HMAC of `body` under `secret`. */
export async function verifySignature(secret, body, header) {
  if (!secret || typeof header !== "string" || !header.startsWith("sha256=")) return false;
  const sig = hexToBytes(header.slice("sha256=".length));
  if (!sig) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const data = typeof body === "string" ? enc.encode(body) : body;
  return crypto.subtle.verify("HMAC", key, sig, data);
}

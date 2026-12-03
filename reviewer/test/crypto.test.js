import assert from "node:assert/strict";
import { createHmac, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { test } from "node:test";
import { appJwt } from "../src/jwt.js";
import { verifySignature } from "../src/signature.js";

const sign = (secret, body) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

test("signature: a correct HMAC passes", async () => {
  assert.equal(await verifySignature("s3cret", '{"a":1}', sign("s3cret", '{"a":1}')), true);
});

test("signature: wrong secret, changed body, bad format or missing header fail", async () => {
  const good = sign("s3cret", "body");
  assert.equal(await verifySignature("other", "body", good), false);
  assert.equal(await verifySignature("s3cret", "body!", good), false);
  assert.equal(await verifySignature("s3cret", "body", good.replace("sha256=", "sha1=")), false);
  assert.equal(await verifySignature("s3cret", "body", "sha256=zz"), false);
  assert.equal(await verifySignature("s3cret", "body", null), false);
  assert.equal(await verifySignature("", "body", good), false);
});

for (const type of ["pkcs1", "pkcs8"]) {
  test(`jwt: RS256 token from a ${type} key verifies and carries iss, iat, exp`, async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type, format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const now = 1_800_000_000;
    const jwt = await appJwt(12345, privateKey, now);
    const [h, b, s] = jwt.split(".");
    const ok = verify("RSA-SHA256", Buffer.from(`${h}.${b}`), createPublicKey(publicKey), Buffer.from(s, "base64url"));
    assert.equal(ok, true);
    assert.deepEqual(JSON.parse(Buffer.from(h, "base64url")), { alg: "RS256", typ: "JWT" });
    assert.deepEqual(JSON.parse(Buffer.from(b, "base64url")), { iat: now - 60, exp: now + 540, iss: "12345" });
  });
}

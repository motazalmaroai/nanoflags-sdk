#!/usr/bin/env node
/**
 * Generates the cross-language test vectors for key endorsements and revocations
 * (docs/design/key-endorsement.md): packages/sdk/test/vectors/key-endorsement-v1.json.
 *
 *   node packages/sdk/scripts/gen-endorsement-vectors.mjs          # rewrite the committed file
 *   node packages/sdk/scripts/gen-endorsement-vectors.mjs --check  # fail when the file is not what this script produces
 *
 * TEST KEYS ONLY. Every key below is derived from a fixed public string (SHA-256 of a label), so the output is deterministic
 * and reproducible by anyone, and none of these keys has any authority anywhere. Real root keys are made offline with
 * scripts/key-ceremony/generate-root.mjs and never appear in this repository. This script deliberately does not share code with
 * the SDK or the ceremony scripts: it is an independent implementation of the message format, so the three can be compared.
 */
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "..", "test", "vectors", "key-endorsement-v1.json");
const NOW = 1790000000;
const SKEW = 300;

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
function testKey(label) {
  const seed = createHash("sha256").update(`nanoflags-test-vector-key:${label}`).digest();
  const priv = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: "der", type: "pkcs8" });
  const x = createPublicKey(priv).export({ format: "jwk" }).x;
  return { priv, x };
}
const roots = { primary: testKey("root-primary"), backup: testKey("root-backup"), stranger: testKey("root-stranger") };
const signing = { k2: testKey("signing-k2").x, k3: testKey("signing-k3").x, k3b: testKey("signing-k3-other").x };

const signMsg = (rootName, message) => sign(null, Buffer.from(message, "utf8"), roots[rootName].priv).toString("base64url");
const endorseMsg = (e) => ["nanoflags-key-endorsement-v1", e.kid, e.publicKey, e.purpose, String(e.notBefore), e.notAfter === null ? "-" : String(e.notAfter)].join("\n");
const revokeMsg = (r) => ["nanoflags-key-revocation-v1", String(r.sequence), String(r.issuedAt), String(r.revoked.length), ...r.revoked.map((x) => `${x.kid} ${x.revokedAt}`)].join("\n");

function endorsement(name, root, fields, expect, opts = {}) {
  const f = { kid: "k2", publicKey: signing.k2, purpose: "bundle-signing", notBefore: NOW - 1000, notAfter: NOW + 100000, ...fields };
  const message = opts.signedMessage ?? endorseMsg(f);
  const doc = { v: 1, type: "key-endorsement", ...f, rootId: root, signature: signMsg(opts.signer ?? root, message) };
  if (opts.mutate) opts.mutate(doc);
  return { name, doc, message: endorseMsg(f), expect };
}
function revocation(name, root, fields, expect, opts = {}) {
  const f = { sequence: 1, issuedAt: NOW - 500, revoked: [{ kid: "k1", revokedAt: NOW - 600 }], ...fields };
  const doc = { v: 1, type: "key-revocation", ...f, rootId: root, signature: signMsg(opts.signer ?? root, opts.signedMessage ?? revokeMsg(f)) };
  if (opts.mutate) opts.mutate(doc);
  return { name, doc, message: revokeMsg(f), expect };
}

const ok = { form: true, rootVerified: true, current: true };
const endorsements = [
  endorsement("valid-primary", "primary", {}, ok),
  endorsement("valid-backup", "backup", {}, ok),
  endorsement("valid-no-expiry", "primary", { notAfter: null }, ok),
  endorsement("valid-unknown-root-hint", "primary", {}, ok, { mutate: (d) => (d.rootId = "nobody") }),
  endorsement("wrong-root", "primary", {}, { form: true, rootVerified: false, current: true }, { signer: "stranger" }),
  endorsement("tampered-kid", "primary", {}, { form: true, rootVerified: false, current: true }, { mutate: (d) => (d.kid = "k9") }),
  endorsement("tampered-public-key", "primary", {}, { form: true, rootVerified: false, current: true }, { mutate: (d) => (d.publicKey = signing.k3) }),
  endorsement("tampered-not-after", "primary", {}, { form: true, rootVerified: false, current: true }, { mutate: (d) => (d.notAfter = null) }),
  endorsement("tampered-signature", "primary", {}, { form: true, rootVerified: false, current: true }, {
    mutate: (d) => (d.signature = (d.signature[0] === "A" ? "B" : "A") + d.signature.slice(1)),
  }),
  endorsement("expired", "primary", { notAfter: NOW - SKEW - 1 }, { form: true, rootVerified: true, current: false }),
  endorsement("expired-at-skew-limit", "primary", { notAfter: NOW - SKEW }, ok),
  endorsement("not-yet-valid", "primary", { notBefore: NOW + SKEW + 1, notAfter: null }, { form: true, rootVerified: true, current: false }),
  endorsement("not-yet-valid-at-skew-limit", "primary", { notBefore: NOW + SKEW, notAfter: null }, ok),
  endorsement("domain-separation-bundle-context", "primary", {}, { form: true, rootVerified: false, current: true }, {
    signedMessage: endorseMsg({ kid: "k2", publicKey: signing.k2, purpose: "bundle-signing", notBefore: NOW - 1000, notAfter: NOW + 100000 }).replace("nanoflags-key-endorsement-v1", "nanoflags-bundle-v1"),
  }),
  endorsement("invalid-purpose", "primary", { purpose: "root-signing" }, { form: false, rootVerified: false, current: false }),
  endorsement("invalid-not-after-before-not-before", "primary", { notBefore: NOW, notAfter: NOW - 1 }, { form: false, rootVerified: false, current: false }),
  endorsement("invalid-kid-newline", "primary", { kid: "k2\nk9" }, { form: false, rootVerified: false, current: false }),
  endorsement("invalid-public-key-length", "primary", { publicKey: `${signing.k2}A` }, { form: false, rootVerified: false, current: false }),
  endorsement("invalid-version", "primary", {}, { form: false, rootVerified: false, current: false }, { mutate: (d) => (d.v = 2) }),
  endorsement("invalid-type", "primary", {}, { form: false, rootVerified: false, current: false }, { mutate: (d) => (d.type = "key-revocation") }),
  endorsement("k3-first", "primary", { kid: "k3", publicKey: signing.k3 }, ok),
  endorsement("k3-other-key", "backup", { kid: "k3", publicKey: signing.k3b }, ok),
];

const revocations = [
  revocation("revokes-k1-seq1", "primary", {}, { form: true, rootVerified: true }),
  revocation("revokes-k1-k2-seq3", "backup", { sequence: 3, revoked: [{ kid: "k1", revokedAt: NOW - 600 }, { kid: "k2", revokedAt: NOW - 100 }] }, { form: true, rootVerified: true }),
  revocation("empty-seq2", "primary", { sequence: 2, revoked: [] }, { form: true, rootVerified: true }),
  revocation("wrong-root", "primary", {}, { form: true, rootVerified: false }, { signer: "stranger" }),
  revocation("tampered-sequence", "primary", { sequence: 2 }, { form: true, rootVerified: false }, { mutate: (d) => (d.sequence = 9) }),
  revocation("tampered-revoked-list", "primary", { sequence: 3, revoked: [{ kid: "k1", revokedAt: NOW - 600 }, { kid: "k2", revokedAt: NOW - 100 }] }, { form: true, rootVerified: false }, {
    mutate: (d) => d.revoked.pop(),
  }),
  revocation("invalid-unsorted", "primary", { sequence: 4, revoked: [{ kid: "k2", revokedAt: NOW }, { kid: "k1", revokedAt: NOW }] }, { form: false, rootVerified: false }),
  revocation("invalid-duplicate-kid", "primary", { sequence: 4, revoked: [{ kid: "k1", revokedAt: NOW }, { kid: "k1", revokedAt: NOW }] }, { form: false, rootVerified: false }),
  revocation("invalid-sequence-zero", "primary", { sequence: 0 }, { form: false, rootVerified: false }),
  revocation("domain-separation-endorsement-context", "primary", {}, { form: true, rootVerified: false }, {
    signedMessage: revokeMsg({ sequence: 1, issuedAt: NOW - 500, revoked: [{ kid: "k1", revokedAt: NOW - 600 }] }).replace("nanoflags-key-revocation-v1", "nanoflags-key-endorsement-v1"),
  }),
];

const scenarios = [
  { name: "unknown-kid-with-valid-endorsement-is-trusted", now: NOW, roots: ["primary", "backup"], endorsements: ["valid-primary"], revocations: [], expectTrusted: { k2: signing.k2 } },
  { name: "backup-root-accepted", now: NOW, roots: ["primary", "backup"], endorsements: ["valid-backup"], revocations: [], expectTrusted: { k2: signing.k2 } },
  { name: "only-the-embedded-roots-count", now: NOW, roots: ["backup"], endorsements: ["valid-primary"], revocations: [], expectTrusted: {} },
  { name: "wrong-root-tampered-and-expired-are-not-trusted", now: NOW, roots: ["primary", "backup"], endorsements: ["wrong-root", "tampered-kid", "tampered-signature", "expired", "not-yet-valid"], revocations: [], expectTrusted: {} },
  { name: "skew-limits-are-inclusive", now: NOW, roots: ["primary"], endorsements: ["expired-at-skew-limit"], revocations: [], expectTrusted: { k2: signing.k2 } },
  { name: "validity-is-evaluated-at-the-clock-given", now: NOW + 100000 + SKEW + 1, roots: ["primary"], endorsements: ["valid-primary"], revocations: [], expectTrusted: {} },
  { name: "revoked-kid-is-not-trusted", now: NOW, roots: ["primary", "backup"], endorsements: ["valid-primary", "k3-first"], revocations: ["revokes-k1-k2-seq3"], expectTrusted: { k3: signing.k3 } },
  { name: "older-revocation-replayed-after-newer-changes-nothing", now: NOW, roots: ["primary", "backup"], endorsements: ["valid-primary"], revocations: ["revokes-k1-k2-seq3", "revokes-k1-seq1", "empty-seq2"], expectTrusted: {} },
  { name: "older-revocation-alone-does-not-revoke-other-kids", now: NOW, roots: ["primary", "backup"], endorsements: ["valid-primary"], revocations: ["revokes-k1-seq1"], expectTrusted: { k2: signing.k2 } },
  { name: "forged-revocation-is-ignored", now: NOW, roots: ["primary", "backup"], endorsements: ["valid-primary"], revocations: ["wrong-root", "tampered-sequence"], expectTrusted: { k2: signing.k2 } },
  { name: "a-kid-with-two-different-keys-is-trusted-for-neither", now: NOW, roots: ["primary", "backup"], endorsements: ["k3-first", "k3-other-key", "valid-primary"], revocations: [], expectTrusted: { k2: signing.k2 } },
  { name: "no-roots-trusts-nothing-by-endorsement", now: NOW, roots: [], endorsements: ["valid-primary"], revocations: [], expectTrusted: {} },
];

export function generate() {
  return {
    spec: "nanoflags-key-endorsement-v1",
    note: "TEST KEYS ONLY (derived from public labels, no authority anywhere). Generated by packages/sdk/scripts/gen-endorsement-vectors.mjs; do not edit by hand. Per-document cases: `message` is the exact text that was signed for the fields the document had BEFORE any `tampered-*` mutation; `form` = the document is valid in form; `rootVerified` = its signature verifies under the roots `primary` and `backup` (not `stranger`); `current` = notBefore - skew <= now <= notAfter + skew at `now` (only meaningful when form is true). Scenarios: only the listed roots (by id) are trusted; `endorsements` and `revocations` name cases of the arrays above, the revocations are seen in the order given; `expectTrusted` maps kid to public key for every key trusted at `now`.",
    clockSkewSeconds: SKEW,
    now: NOW,
    roots: { primary: roots.primary.x, backup: roots.backup.x, stranger: roots.stranger.x },
    signingKeys: signing,
    endorsements,
    revocations,
    scenarios,
  };
}

const text = `${JSON.stringify(generate(), null, 2)}\n`;
if (process.argv.includes("--check")) {
  let current = "";
  try {
    current = readFileSync(OUT, "utf8");
  } catch {
    /* missing */
  }
  if (current !== text) {
    console.error("key-endorsement-v1.json is out of date: run node packages/sdk/scripts/gen-endorsement-vectors.mjs");
    process.exit(1);
  }
} else if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(OUT, text);
  console.log(`wrote ${OUT}`);
}
export { text as vectorsText, OUT as vectorsPath };

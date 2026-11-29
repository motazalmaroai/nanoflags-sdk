import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "../src/index";
import { importRoots, parseRevocation, verifyEndorsement, verifyRevocation } from "../src/endorse";
import { BASE, SERVER_KEY, makeBundle } from "./helpers";
import { makeSigner, mockRoutes, signedResponse } from "./v2helpers";

/**
 * The offline key-ceremony scripts (scripts/key-ceremony/, monorepo only: the folder does not exist in the public SDK mirror, and
 * these tests are skipped there) round-trip through the SDK verifier. Every key is a throwaway made by the scripts or the test.
 */
const DIR = new URL("../../../scripts/key-ceremony/", import.meta.url).pathname;
const present = existsSync(join(DIR, "generate-root.mjs"));

let tmp = "";
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "nf-ceremony-"));
});
afterAll(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

function node(script: string, args: string[]) {
  const r = spawnSync(process.execPath, [join(DIR, script), ...args], { cwd: tmp, encoding: "utf8" });
  return { status: r.status, out: r.stdout, err: r.stderr, all: `${r.stdout}${r.stderr}` };
}
const p = (name: string) => join(tmp, name);
const json = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;

describe.skipIf(!present)("scripts/key-ceremony", () => {
  const dir = () => p("roots");
  const gen = (id: string) => node("generate-root.mjs", ["--id", id, "--out", dir()]);

  describe("generate-root.mjs", () => {
    it("writes a 0600 private JWK and a public key file, prints the public key and never the private one", () => {
      const r = gen("primary");
      expect(r.status).toBe(0);
      const priv = json(join(dir(), "root-primary.jwk")) as { kty: string; crv: string; x: string; d: string; kid: string };
      expect(priv).toMatchObject({ kty: "OKP", crv: "Ed25519", kid: "primary" });
      expect(priv.d).toHaveLength(43);
      expect(statSync(join(dir(), "root-primary.jwk")).mode & 0o777).toBe(0o600);
      const pub = readFileSync(join(dir(), "root-primary.pub"), "utf8").trim();
      expect(pub).toBe(priv.x);
      expect(r.out).toContain(pub);
      expect(r.all).not.toContain(priv.d);
      expect(r.all).toContain('{ id: "primary", x: "');
    });

    it("never overwrites an existing key, and rejects bad arguments (exit 2)", () => {
      const before = readFileSync(join(dir(), "root-primary.jwk"), "utf8");
      const again = gen("primary");
      expect(again.status).toBe(2);
      expect(again.err).toContain("refusing to overwrite");
      expect(readFileSync(join(dir(), "root-primary.jwk"), "utf8")).toBe(before);
      expect(node("generate-root.mjs", ["--id", "bad id", "--out", dir()]).status).toBe(2);
      expect(node("generate-root.mjs", ["--out", dir()]).status).toBe(2);
      expect(node("generate-root.mjs", ["--id", "x", "--out", dir(), "--private"]).status).toBe(2);
    });

    it("two generations give different keys (primary and backup are separate pairs)", () => {
      expect(gen("backup").status).toBe(0);
      expect(readFileSync(join(dir(), "root-backup.pub"), "utf8")).not.toBe(readFileSync(join(dir(), "root-primary.pub"), "utf8"));
    });
  });

  describe("endorse.mjs and verify.mjs round trip through the SDK verifier", () => {
    let signer: Awaited<ReturnType<typeof makeSigner>>;
    const rootsFor = async (...ids: string[]) => importRoots(ids.map((id) => ({ id, x: readFileSync(join(dir(), `root-${id}.pub`), "utf8").trim() })));
    beforeAll(async () => {
      signer = await makeSigner("k2");
      writeFileSync(p("signing_public.k2.jwk"), JSON.stringify(signer.publicJwk));
    });

    it("an endorsement made from a public JWK file is accepted by the SDK, by the right root only", async () => {
      const r = node("endorse.mjs", ["--root", join(dir(), "root-primary.jwk"), "--public-jwk", p("signing_public.k2.jwk"), "--valid-days", "730", "--out", p("e-k2.json")]);
      expect(r.status).toBe(0);
      expect(r.all).not.toContain(json(join(dir(), "root-primary.jwk")).d as string);
      const doc = json(p("e-k2.json"));
      expect(doc).toMatchObject({ v: 1, type: "key-endorsement", kid: "k2", publicKey: signer.publicJwk.x, purpose: "bundle-signing", rootId: "primary" });
      expect((doc.notAfter as number) - (doc.notBefore as number)).toBe(730 * 86400);
      expect(await verifyEndorsement(doc, await rootsFor("primary"))).not.toBeNull();
      expect(await verifyEndorsement(doc, await rootsFor("primary", "backup"))).not.toBeNull();
      expect(await verifyEndorsement(doc, await rootsFor("backup"))).toBeNull();
      expect(statSync(p("e-k2.json")).mode & 0o777).toBe(0o644);
    });

    it("the backup root signs endorsements the SDK accepts when only the backup is configured", async () => {
      const r = node("endorse.mjs", ["--root", join(dir(), "root-backup.jwk"), "--kid", "k3", "--public-key", signer.publicJwk.x!, "--no-expiry", "--out", p("e-k3.json")]);
      expect(r.status).toBe(0);
      const doc = json(p("e-k3.json"));
      expect(doc).toMatchObject({ kid: "k3", notAfter: null, rootId: "backup" });
      expect(await verifyEndorsement(doc, await rootsFor("backup"))).not.toBeNull();
    });

    it("verify.mjs agrees with the SDK: ok for the right root, failure (exit 1) for the wrong one or a tampered file or an expired window", () => {
      const pub = join(dir(), "root-primary.pub");
      expect(node("verify.mjs", [p("e-k2.json"), "--root-pub", pub]).status).toBe(0);
      expect(node("verify.mjs", [p("e-k2.json"), "--root-pub", readFileSync(pub, "utf8").trim()]).status).toBe(0);
      expect(node("verify.mjs", [p("e-k2.json"), "--root-pub", join(dir(), "root-backup.pub")]).status).toBe(1);
      expect(node("verify.mjs", [p("e-k2.json"), "--root-pub", join(dir(), "root-backup.pub"), "--root-pub", pub]).status).toBe(0);
      const tampered = { ...json(p("e-k2.json")), kid: "k9" };
      writeFileSync(p("e-tampered.json"), JSON.stringify(tampered));
      const t = node("verify.mjs", [p("e-tampered.json"), "--root-pub", pub]);
      expect(t.status).toBe(1);
      expect(t.out).toContain("FAIL");
      const farFuture = node("verify.mjs", [p("e-k2.json"), "--root-pub", pub, "--now", "2100-01-01"]);
      expect(farFuture.status).toBe(1);
      expect(farFuture.out).toContain("NOT valid");
      expect(node("verify.mjs", [p("e-k2.json")]).status).toBe(2);
    });

    it("validity options: exactly one expiry choice is required, a future --not-before is honoured, and the root key itself cannot be endorsed", () => {
      const base = ["--root", join(dir(), "root-primary.jwk"), "--kid", "k5", "--public-key", signer.publicJwk.x!];
      expect(node("endorse.mjs", [...base, "--out", p("x1.json")]).status).toBe(2); // no expiry choice
      expect(node("endorse.mjs", [...base, "--valid-days", "5", "--no-expiry", "--out", p("x2.json")]).status).toBe(2); // two choices
      expect(node("endorse.mjs", [...base, "--not-after", "2020-01-01", "--not-before", "2021-01-01", "--out", p("x3.json")]).status).toBe(2);
      expect(node("endorse.mjs", [...base, "--valid-days", "0", "--out", p("x4.json")]).status).toBe(2);
      const future = node("endorse.mjs", [...base, "--not-before", "2100-01-01", "--no-expiry", "--out", p("e-future.json")]);
      expect(future.status).toBe(0);
      expect(json(p("e-future.json")).notBefore).toBe(Math.floor(Date.parse("2100-01-01") / 1000));
      expect(node("verify.mjs", [p("e-future.json"), "--root-pub", join(dir(), "root-primary.pub")]).status).toBe(1); // not valid yet
      const rootPub = readFileSync(join(dir(), "root-primary.pub"), "utf8").trim();
      expect(node("endorse.mjs", ["--root", join(dir(), "root-primary.jwk"), "--kid", "k6", "--public-key", rootPub, "--no-expiry", "--out", p("x5.json")]).status).toBe(2);
    });

    it("refuses to overwrite a statement, a private JWK as 'public' input, a mismatched kid, and a non-key file as root", () => {
      const again = node("endorse.mjs", ["--root", join(dir(), "root-primary.jwk"), "--public-jwk", p("signing_public.k2.jwk"), "--no-expiry", "--out", p("e-k2.json")]);
      expect(again.status).toBe(2);
      expect(again.err).toContain("refusing to overwrite");
      expect(node("endorse.mjs", ["--root", join(dir(), "root-primary.jwk"), "--public-jwk", join(dir(), "root-primary.jwk"), "--kid", "k7", "--no-expiry", "--out", p("x6.json")]).status).toBe(2);
      expect(node("endorse.mjs", ["--root", join(dir(), "root-primary.jwk"), "--kid", "other", "--public-jwk", p("signing_public.k2.jwk"), "--no-expiry", "--out", p("x7.json")]).status).toBe(2);
      expect(node("endorse.mjs", ["--root", p("signing_public.k2.jwk"), "--kid", "k8", "--public-key", signer.publicJwk.x!, "--no-expiry", "--out", p("x8.json")]).status).toBe(2);
    });

    it("a script-made endorsement lets a client trust an unknown signing key; without it the key is refused", async () => {
      const bundleRoutes = async () => ({ "/v1/bundle": await signedResponse(signer, makeBundle(3)), "/v1/keys": new Response(JSON.stringify({ keys: [{ ...signer.publicJwk, alg: "EdDSA", use: "sig", status: "active" }], endorsements: [json(p("e-k2.json"))] })) });
      const roots = [{ id: "primary", x: readFileSync(join(dir(), "root-primary.pub"), "utf8").trim() }, { id: "backup", x: readFileSync(join(dir(), "root-backup.pub"), "utf8").trim() }];
      const mk = (edge: ReturnType<typeof mockRoutes>, endorsementRoots: typeof roots) => createClient({ sdkKey: SERVER_KEY, baseUrl: BASE, streaming: false, pollIntervalMs: 0, events: false, store: false, fetch: edge.fetch, verify: { publicKeys: "fetch", endorsementRoots } });
      const ok = mk(mockRoutes(await bundleRoutes()), roots);
      await ok.ready();
      expect(ok.revision).toBe(3);
      ok.close();
      const strangerRoots = [{ id: "primary", x: (await makeSigner("s")).publicJwk.x! }];
      const refused = mk(mockRoutes(await bundleRoutes()), strangerRoots);
      await refused.ready();
      expect(refused.revision).toBeNull();
      refused.close();
    });
  });

  describe("revoke.mjs", () => {
    const roots = async () => importRoots([{ id: "primary", x: readFileSync(join(dir(), "root-primary.pub"), "utf8").trim() }, { id: "backup", x: readFileSync(join(dir(), "root-backup.pub"), "utf8").trim() }]);

    it("the first statement has sequence 1; the next one is cumulative with sequence + 1; both verify in the SDK", async () => {
      const first = node("revoke.mjs", ["--root", join(dir(), "root-primary.jwk"), "--kid", "k1", "--out", p("rev-1.json")]);
      expect(first.status).toBe(0);
      const d1 = json(p("rev-1.json"));
      expect(d1).toMatchObject({ v: 1, type: "key-revocation", sequence: 1, rootId: "primary" });
      expect(await verifyRevocation(d1, await roots())).not.toBeNull();
      const second = node("revoke.mjs", ["--root", join(dir(), "root-backup.jwk"), "--kid", "k9", "--kid", "k2", "--previous", p("rev-1.json"), "--out", p("rev-2.json")]);
      expect(second.status).toBe(0);
      const d2 = json(p("rev-2.json"));
      const parsed = parseRevocation(d2)!;
      expect(parsed.sequence).toBe(2);
      expect(parsed.revoked.map((r) => r.kid)).toEqual(["k1", "k2", "k9"]); // sorted, cumulative
      expect(parsed.revoked[0]!.revokedAt).toBe((d1.revoked as { revokedAt: number }[])[0]!.revokedAt); // the original time is kept
      expect(await verifyRevocation(d2, await roots())).not.toBeNull();
      expect(node("verify.mjs", [p("rev-2.json"), "--root-pub", join(dir(), "root-backup.pub")]).status).toBe(0);
      expect(node("verify.mjs", [p("rev-2.json"), "--root-pub", join(dir(), "root-primary.pub")]).status).toBe(1);
    });

    it("refuses a sequence that does not go up, a broken previous file and a missing kid; never overwrites", () => {
      const rk = join(dir(), "root-primary.jwk");
      expect(node("revoke.mjs", ["--root", rk, "--kid", "k3", "--previous", p("rev-2.json"), "--sequence", "2", "--out", p("r-a.json")]).status).toBe(2);
      expect(node("revoke.mjs", ["--root", rk, "--kid", "k3", "--previous", p("rev-2.json"), "--sequence", "10", "--out", p("r-b.json")]).status).toBe(0);
      expect(json(p("r-b.json")).sequence).toBe(10);
      writeFileSync(p("bad-prev.json"), JSON.stringify({ ...json(p("rev-2.json")), revoked: [{ kid: "z", revokedAt: 1 }, { kid: "a", revokedAt: 1 }] }));
      expect(node("revoke.mjs", ["--root", rk, "--kid", "k3", "--previous", p("bad-prev.json"), "--out", p("r-c.json")]).status).toBe(2);
      expect(node("revoke.mjs", ["--root", rk, "--out", p("r-d.json")]).status).toBe(2);
      expect(node("revoke.mjs", ["--root", rk, "--kid", "k3", "--out", p("rev-1.json")]).status).toBe(2);
    });
  });

  describe("assemble.mjs", () => {
    it("builds the upload file the publisher expects, and verify.mjs checks all of it", () => {
      const r = node("assemble.mjs", ["--endorsement", p("e-k2.json"), "--endorsement", p("e-k3.json"), "--revocation", p("rev-2.json"), "--out", p("upload.json")]);
      expect(r.status).toBe(0);
      const up = json(p("upload.json")) as { endorsements: unknown[]; revocation: { sequence: number } };
      expect(up.endorsements).toHaveLength(2);
      expect(up.revocation.sequence).toBe(2);
      const v = node("verify.mjs", [p("upload.json"), "--root-pub", join(dir(), "root-primary.pub"), "--root-pub", join(dir(), "root-backup.pub")]);
      expect(v.status).toBe(0);
      expect(v.out.match(/^OK/gm)).toHaveLength(3);
    });

    it("refuses malformed statements and two public keys under one kid", () => {
      writeFileSync(p("e-dup.json"), JSON.stringify({ ...json(p("e-k2.json")), publicKey: json(p("e-k3.json")).publicKey === json(p("e-k2.json")).publicKey ? "A".repeat(43) : json(p("e-k3.json")).publicKey }));
      expect(node("assemble.mjs", ["--endorsement", p("e-k2.json"), "--endorsement", p("e-dup.json"), "--out", p("up2.json")]).status).toBe(2);
      writeFileSync(p("junk.json"), JSON.stringify({ v: 1 }));
      expect(node("assemble.mjs", ["--endorsement", p("junk.json"), "--out", p("up3.json")]).status).toBe(2);
      expect(node("assemble.mjs", ["--endorsement", p("e-k2.json")]).status).toBe(2);
    });
  });

  describe("message format agrees with the cross-language vectors", () => {
    it("the ceremony library builds exactly the vector messages and verifies the vector signatures", async () => {
      const lib = (await import(/* @vite-ignore */ join(DIR, "lib.mjs"))) as {
        endorsementMessage(d: unknown): string;
        revocationMessage(d: unknown): string;
        verifyText(x: string, sig: string, text: string): boolean;
      };
      const v = JSON.parse(readFileSync(new URL("./vectors/key-endorsement-v1.json", import.meta.url), "utf8")) as {
        roots: Record<string, string>;
        endorsements: { name: string; doc: { rootId: string; signature: string }; message: string; expect: { rootVerified: boolean; form: boolean } }[];
        revocations: { name: string; doc: { rootId: string; signature: string }; message: string; expect: { rootVerified: boolean; form: boolean } }[];
      };
      let checked = 0;
      for (const c of v.endorsements) {
        if (!c.expect.rootVerified) continue;
        expect(lib.endorsementMessage(c.doc)).toBe(c.message);
        expect(lib.verifyText(v.roots[c.doc.rootId === "nobody" ? "primary" : c.doc.rootId]!, c.doc.signature, c.message), c.name).toBe(true);
        checked++;
      }
      for (const c of v.revocations) {
        if (!c.expect.rootVerified) continue;
        expect(lib.revocationMessage(c.doc)).toBe(c.message);
        expect(lib.verifyText(v.roots[c.doc.rootId]!, c.doc.signature, c.message), c.name).toBe(true);
        checked++;
      }
      expect(checked).toBeGreaterThan(8);
    });
  });
});

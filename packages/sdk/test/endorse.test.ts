import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { applyRevocation, CLOCK_SKEW_SECONDS, endorsedKeys, endorsementMessage, importRoots, inWindow, parseEndorsement, parseRevocation, revocationDoc, revocationMessage, verifyEndorsement, verifyRevocation, type RevocationState } from "../src/endorse";
import { ROOT_KEYS_EMBEDDED, ROOT_PUBLIC_KEYS } from "../src/roots";
// @ts-expect-error plain ESM script without types
import { vectorsText } from "../scripts/gen-endorsement-vectors.mjs";
// @ts-expect-error plain ESM script without types
import { checkRoots } from "../scripts/assert-roots.mjs";

interface Case { name: string; doc: unknown; message: string; expect: { form: boolean; rootVerified: boolean; current?: boolean } }
interface Scenario { name: string; now: number; roots: string[]; endorsements: string[]; revocations: string[]; expectTrusted: Record<string, string> }
const vectorsPath = new URL("./vectors/key-endorsement-v1.json", import.meta.url);
const vectors = JSON.parse(readFileSync(vectorsPath, "utf8")) as {
  clockSkewSeconds: number;
  now: number;
  roots: Record<string, string>;
  endorsements: Case[];
  revocations: Case[];
  scenarios: Scenario[];
};

const rootList = (ids: string[]) => ids.map((id) => ({ id, x: vectors.roots[id]! }));

describe("the roots embedded in this SDK", () => {
  it("are EMPTY until the owner has generated the real roots and a release embeds them (the check is off, the old behaviour stays)", () => {
    // If this fails because roots were embedded: that is the intended change. Update this test, and make sure
    // packages/sdk/scripts/assert-roots.mjs passes (primary and backup both present) and the edge serves endorsements.
    expect(ROOT_PUBLIC_KEYS).toEqual([]);
    expect(ROOT_KEYS_EMBEDDED).toBe(false);
  });

  it("the release assertion rejects an empty or incomplete list and accepts primary + backup", () => {
    const x1 = "SulT7k5_ceDy9n7CUYdsnLcyPWE5TG9og2Ulb1ckJBA";
    const x2 = "RLVgUqsW9PxXOuV1cH0_RBf0VqUVDxwOAEDlWByVQfk";
    expect(checkRoots([]).ok).toBe(false);
    expect(checkRoots([{ id: "primary", x: x1 }]).ok).toBe(false);
    expect(checkRoots([{ id: "primary", x: x1 }, { id: "backup", x: x1 }]).ok).toBe(false); // the same key twice
    expect(checkRoots([{ id: "primary", x: x1 }, { id: "backup", x: "short" }]).ok).toBe(false);
    expect(checkRoots([{ id: "primary", x: x1 }, { id: "backup", x: x2 }]).ok).toBe(true);
  });
});

describe("test vectors (cross-language, packages/sdk/test/vectors/key-endorsement-v1.json)", () => {
  it("the committed file is exactly what the generator script produces", () => {
    expect(readFileSync(vectorsPath, "utf8")).toBe(vectorsText);
  });

  it("every endorsement case: the SDK message equals the vector message, form / root / validity outcomes match", async () => {
    const roots = await importRoots(rootList(["primary", "backup"]));
    expect(vectors.clockSkewSeconds).toBe(CLOCK_SKEW_SECONDS);
    for (const c of vectors.endorsements) {
      const parsed = parseEndorsement(c.doc);
      expect(parsed !== null, `${c.name}: form`).toBe(c.expect.form);
      if (c.expect.rootVerified) expect(endorsementMessage(parsed!), `${c.name}: message`).toBe(c.message);
      const verified = await verifyEndorsement(c.doc, roots);
      expect(verified !== null, `${c.name}: rootVerified`).toBe(c.expect.rootVerified);
      if (verified) expect(inWindow({ notBefore: verified.notBefore, notAfter: verified.notAfter }, vectors.now), `${c.name}: current`).toBe(c.expect.current);
    }
  });

  it("every revocation case: form and root verification match", async () => {
    const roots = await importRoots(rootList(["primary", "backup"]));
    for (const c of vectors.revocations) {
      const parsed = parseRevocation(c.doc);
      expect(parsed !== null, `${c.name}: form`).toBe(c.expect.form);
      if (c.expect.rootVerified) expect(revocationMessage(parsed!), `${c.name}: message`).toBe(c.message);
      expect((await verifyRevocation(c.doc, roots)) !== null, `${c.name}: rootVerified`).toBe(c.expect.rootVerified);
    }
  });

  it("every scenario: the trusted (kid, public key) set at `now` matches", async () => {
    for (const sc of vectors.scenarios) {
      const roots = await importRoots(rootList(sc.roots));
      const docs = sc.endorsements.map((n) => vectors.endorsements.find((c) => c.name === n)!.doc);
      const keys = await endorsedKeys(docs, roots);
      let state: RevocationState | null = null;
      for (const n of sc.revocations) {
        const doc = vectors.revocations.find((c) => c.name === n)!.doc;
        const r = await verifyRevocation(doc, roots);
        if (r) state = applyRevocation(state, r, revocationDoc(r));
      }
      const trusted: Record<string, string> = {};
      for (const k of keys) if (!state?.kids.has(k.kid) && k.windows.some((w) => inWindow(w, sc.now))) trusted[k.kid] = k.publicKey;
      expect(trusted, sc.name).toEqual(sc.expectTrusted);
    }
  });
});

describe("form checks", () => {
  const good = vectors.endorsements.find((c) => c.name === "valid-primary")!.doc as Record<string, unknown>;
  it("a valid document parses; unknown members are ignored; a missing or wrong type of any signed field is refused", () => {
    expect(parseEndorsement(good)).not.toBeNull();
    expect(parseEndorsement({ ...good, extra: 1 })).not.toBeNull();
    for (const [k, v] of [["kid", 5], ["publicKey", null], ["purpose", undefined], ["notBefore", "1"], ["notBefore", 1.5], ["notBefore", -1], ["notAfter", "x"], ["signature", "short"], ["rootId", 7]] as const) {
      expect(parseEndorsement({ ...good, [k]: v }), `${k}=${String(v)}`).toBeNull();
    }
    expect(parseEndorsement(null)).toBeNull();
    expect(parseEndorsement([good])).toBeNull();
    expect(parseEndorsement("{}")).toBeNull();
  });
  it("a revocation needs sorted unique kids and sequence >= 1", () => {
    const rev = vectors.revocations.find((c) => c.name === "revokes-k1-k2-seq3")!.doc as { revoked: unknown[] };
    expect(parseRevocation(rev)).not.toBeNull();
    expect(parseRevocation({ ...rev, revoked: [...rev.revoked].reverse() })).toBeNull();
    expect(parseRevocation({ ...rev, revoked: "k1" })).toBeNull();
    expect(parseRevocation({ ...rev, revoked: new Array(1025).fill({ kid: "k", revokedAt: 1 }) })).toBeNull();
  });
});

describe("revocation state", () => {
  const mk = (sequence: number, kids: string[]) => ({ sequence, issuedAt: 1, revoked: kids.map((kid) => ({ kid, revokedAt: 1 })), rootId: null, signature: "" });
  it("an older sequence changes nothing; an equal or newer one is taken and kids are never un-revoked in a session", () => {
    const s1 = applyRevocation(null, mk(5, ["a", "b"]), "d5");
    const stale = applyRevocation(s1, mk(2, ["a"]), "d2");
    expect(stale).toBe(s1);
    const equal = applyRevocation(s1, mk(5, ["c"]), "d5b");
    expect(equal.sequence).toBe(5);
    expect([...equal.kids].sort()).toEqual(["a", "b", "c"]);
    const newer = applyRevocation(equal, mk(7, []), "d7");
    expect(newer.sequence).toBe(7);
    expect([...newer.kids].sort()).toEqual(["a", "b", "c"]);
    expect(newer.doc).toBe("d7");
  });
});

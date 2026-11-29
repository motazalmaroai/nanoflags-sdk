/**
 * Key endorsements and revocations (SDK bug 4). Full specification: docs/design/key-endorsement.md.
 *
 * An offline ROOT key signs a statement "kid K is public key P, for bundle signing, valid A..B" (endorsement) or "these kids are
 * revoked" (revocation, with a sequence number). The SDK trusts a key it learned from `GET /v1/keys` only through such a
 * statement. Only PUBLIC keys are handled here.
 *
 * endorsement message = "nanoflags-key-endorsement-v1\n<kid>\n<publicKey>\n<purpose>\n<notBefore>\n<notAfter | ->"
 * revocation message  = "nanoflags-key-revocation-v1\n<sequence>\n<issuedAt>\n<count>\n<kid> <revokedAt>\n…"  (no trailing newline)
 */
import { base64UrlDecode, importPublicKeys, utf8, type ImportedKey, type SignatureCrypto } from "./verify.js";
import type { RootKey } from "./roots.js";

export const ENDORSEMENT_CONTEXT = "nanoflags-key-endorsement-v1";
export const REVOCATION_CONTEXT = "nanoflags-key-revocation-v1";
/** Clock skew allowed at both ends of a validity window, in seconds. */
export const CLOCK_SKEW_SECONDS = 300;
export const BUNDLE_SIGNING = "bundle-signing";
export const MAX_ENDORSEMENTS = 64;
export const MAX_REVOKED = 1024;

const KID = /^[A-Za-z0-9._-]{1,64}$/;
const B64_KEY = /^[A-Za-z0-9_-]{43}$/;
const B64_SIG = /^[A-Za-z0-9_-]{86}$/;

export interface Endorsement {
  kid: string;
  publicKey: string;
  purpose: typeof BUNDLE_SIGNING;
  notBefore: number;
  notAfter: number | null;
  rootId: string | null;
  signature: string;
}

export interface Revocation {
  sequence: number;
  issuedAt: number;
  revoked: { kid: string; revokedAt: number }[];
  rootId: string | null;
  signature: string;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isUint = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function parseRootId(v: unknown): string | null | undefined {
  if (v === undefined || v === null) return null;
  return typeof v === "string" && KID.test(v) ? v : undefined;
}

/** Strict form check of an endorsement document; null when it is not a valid v1 endorsement. The signature is NOT checked. */
export function parseEndorsement(doc: unknown): Endorsement | null {
  if (!isObj(doc) || doc.v !== 1 || doc.type !== "key-endorsement") return null;
  const { kid, publicKey, purpose, notBefore, notAfter, signature } = doc;
  const rootId = parseRootId(doc.rootId);
  if (typeof kid !== "string" || !KID.test(kid)) return null;
  if (typeof publicKey !== "string" || !B64_KEY.test(publicKey)) return null;
  if (purpose !== BUNDLE_SIGNING) return null;
  if (!isUint(notBefore)) return null;
  if (notAfter !== null && (!isUint(notAfter) || notAfter < notBefore)) return null;
  if (typeof signature !== "string" || !B64_SIG.test(signature)) return null;
  if (rootId === undefined) return null;
  return { kid, publicKey, purpose, notBefore, notAfter: notAfter as number | null, rootId, signature };
}

/** Strict form check of a revocation document (entries sorted by kid, unique); the signature is NOT checked. */
export function parseRevocation(doc: unknown): Revocation | null {
  if (!isObj(doc) || doc.v !== 1 || doc.type !== "key-revocation") return null;
  const { sequence, issuedAt, revoked, signature } = doc;
  const rootId = parseRootId(doc.rootId);
  if (!isUint(sequence) || sequence < 1 || !isUint(issuedAt)) return null;
  if (!Array.isArray(revoked) || revoked.length > MAX_REVOKED) return null;
  if (typeof signature !== "string" || !B64_SIG.test(signature) || rootId === undefined) return null;
  const out: { kid: string; revokedAt: number }[] = [];
  for (const e of revoked) {
    if (!isObj(e) || typeof e.kid !== "string" || !KID.test(e.kid) || !isUint(e.revokedAt)) return null;
    if (out.length > 0 && !(out[out.length - 1]!.kid < e.kid)) return null; // sorted ascending, no duplicates
    out.push({ kid: e.kid, revokedAt: e.revokedAt });
  }
  return { sequence, issuedAt, revoked: out, rootId, signature };
}

export function endorsementMessage(e: Pick<Endorsement, "kid" | "publicKey" | "purpose" | "notBefore" | "notAfter">): string {
  return [ENDORSEMENT_CONTEXT, e.kid, e.publicKey, e.purpose, String(e.notBefore), e.notAfter === null ? "-" : String(e.notAfter)].join("\n");
}

export function revocationMessage(r: Pick<Revocation, "sequence" | "issuedAt" | "revoked">): string {
  return [REVOCATION_CONTEXT, String(r.sequence), String(r.issuedAt), String(r.revoked.length), ...r.revoked.map((e) => `${e.kid} ${e.revokedAt}`)].join("\n");
}

/** Imports the embedded / configured root public keys. Malformed entries are skipped (an unusable root can never verify). */
export async function importRoots(roots: readonly RootKey[], crypto?: SignatureCrypto): Promise<ImportedKey[]> {
  const jwks = roots
    .filter((r) => r && typeof r.id === "string" && typeof r.x === "string" && B64_KEY.test(r.x))
    .map((r) => ({ kty: "OKP", crv: "Ed25519", x: r.x, kid: r.id }));
  const out: ImportedKey[] = [];
  for (const jwk of jwks) {
    try {
      out.push(...(await importPublicKeys([jwk], crypto)));
    } catch {
      /* not a usable key: it can never verify anything */
    }
  }
  return out;
}

/** True when one of `roots` (the hinted root first) verifies `signature` over `message`. Never throws. */
async function signedByRoot(roots: readonly ImportedKey[], rootId: string | null, signature: string, message: string): Promise<boolean> {
  let sig: Uint8Array<ArrayBuffer>;
  try {
    sig = base64UrlDecode(signature);
  } catch {
    return false;
  }
  if (sig.length !== 64) return false;
  const data = utf8(message);
  const ordered = rootId === null ? roots : [...roots.filter((r) => r.kid === rootId), ...roots.filter((r) => r.kid !== rootId)];
  for (const r of ordered) {
    try {
      if (await r.verify(sig, data)) return true;
    } catch {
      /* try the next root */
    }
  }
  return false;
}

/** The endorsement when it is well-formed and signed by one of `roots`; the validity window is checked separately. */
export async function verifyEndorsement(doc: unknown, roots: readonly ImportedKey[]): Promise<Endorsement | null> {
  const e = parseEndorsement(doc);
  if (!e || roots.length === 0) return null;
  return (await signedByRoot(roots, e.rootId, e.signature, endorsementMessage(e))) ? e : null;
}

/** The revocation when it is well-formed and signed by one of `roots`. */
export async function verifyRevocation(doc: unknown, roots: readonly ImportedKey[]): Promise<Revocation | null> {
  const r = parseRevocation(doc);
  if (!r || roots.length === 0) return null;
  return (await signedByRoot(roots, r.rootId, r.signature, revocationMessage(r))) ? r : null;
}

export interface Window {
  notBefore: number;
  notAfter: number | null;
}

/** True when `now` (unix seconds) is inside the window, allowing `CLOCK_SKEW_SECONDS` at both ends. */
export function inWindow(w: Window, now: number): boolean {
  return now >= w.notBefore - CLOCK_SKEW_SECONDS && (w.notAfter === null || now <= w.notAfter + CLOCK_SKEW_SECONDS);
}

/** A key trusted through endorsements: usable at `now` when one of its windows contains it. */
export type EndorsedKey = ImportedKey & { kid: string; publicKey: string; windows: Window[] };

/**
 * The keys that verified endorsements vouch for. A kid named with two different public keys is conflicted and dropped
 * (fail closed). Windows are kept so that validity is evaluated again at every use.
 */
export async function endorsedKeys(docs: readonly unknown[], roots: readonly ImportedKey[], crypto?: SignatureCrypto): Promise<EndorsedKey[]> {
  const byKid = new Map<string, { publicKey: string; windows: Window[] } | "conflict">();
  for (const doc of docs.slice(0, MAX_ENDORSEMENTS)) {
    const e = await verifyEndorsement(doc, roots);
    if (!e) continue;
    const have = byKid.get(e.kid);
    if (have === "conflict") continue;
    if (have === undefined) byKid.set(e.kid, { publicKey: e.publicKey, windows: [{ notBefore: e.notBefore, notAfter: e.notAfter }] });
    else if (have.publicKey !== e.publicKey) byKid.set(e.kid, "conflict");
    else have.windows.push({ notBefore: e.notBefore, notAfter: e.notAfter });
  }
  const out: EndorsedKey[] = [];
  for (const [kid, v] of byKid) {
    if (v === "conflict") continue;
    let imported: ImportedKey[];
    try {
      imported = await importPublicKeys([{ kty: "OKP", crv: "Ed25519", x: v.publicKey, kid }], crypto);
    } catch {
      continue; // not a usable Ed25519 key
    }
    if (imported.length === 1) out.push({ ...imported[0]!, kid, publicKey: v.publicKey, windows: v.windows });
  }
  return out;
}

/** What the SDK knows about revocations: the highest verified sequence, the revoked kids, and the statement to persist. */
export interface RevocationState {
  sequence: number;
  kids: ReadonlySet<string>;
  doc: unknown;
}

/**
 * The state after seeing `r`, or `held` unchanged when `r` is older than what was already seen (replay of a shorter list).
 * An equal or higher sequence is taken; the kids of earlier statements stay revoked within the session (a kid is never un-revoked).
 */
export function applyRevocation(held: RevocationState | null, r: Revocation, doc: unknown): RevocationState {
  if (held && r.sequence < held.sequence) return held;
  const kids = new Set(held?.kids ?? []);
  for (const e of r.revoked) kids.add(e.kid);
  return { sequence: r.sequence, kids, doc };
}

/** The statement as it is persisted: only the members that are signed, plus the root hint. */
export function revocationDoc(r: Revocation): Record<string, unknown> {
  return { v: 1, type: "key-revocation", sequence: r.sequence, issuedAt: r.issuedAt, revoked: r.revoked.map((e) => ({ kid: e.kid, revokedAt: e.revokedAt })), ...(r.rootId ? { rootId: r.rootId } : {}), signature: r.signature };
}

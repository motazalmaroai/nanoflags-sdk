package io.nanoflags.server;

import io.nanoflags.server.engine.JsonValue;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Key endorsements and revocations (SDK bug 4). Specification: {@code docs/design/key-endorsement.md}; the reference is
 * the JS SDK ({@code packages/sdk/src/endorse.ts}) and both are tested against the same vectors.
 *
 * <p>An offline ROOT key signs "kid K is public key P, for bundle signing, valid A..B" (endorsement) or "these kids are
 * revoked" (revocation, with a sequence number). The SDK trusts a key it learned from {@code GET /v1/keys} only through
 * such a statement. Only PUBLIC keys are handled here.
 */
final class Endorse {
    private Endorse() {}

    static final String ENDORSEMENT_CONTEXT = "nanoflags-key-endorsement-v1";
    static final String REVOCATION_CONTEXT = "nanoflags-key-revocation-v1";
    /** Clock skew allowed at both ends of a validity window, in seconds. */
    static final long CLOCK_SKEW_SECONDS = 300;
    static final String BUNDLE_SIGNING = "bundle-signing";
    static final int MAX_ENDORSEMENTS = 64;
    static final int MAX_REVOKED = 1024;

    private static final Pattern KID = Pattern.compile("[A-Za-z0-9._-]{1,64}");
    private static final Pattern B64_KEY = Pattern.compile("[A-Za-z0-9_-]{43}");
    private static final Pattern B64_SIG = Pattern.compile("[A-Za-z0-9_-]{86}");
    /** 2^53 - 1, the largest integer JS (and so the signer) represents exactly. */
    private static final double MAX_SAFE = 9007199254740991.0;
    private static final String INVALID = new String("invalid-root-id");

    static final class Endorsement {
        final String kid;
        final String publicKey;
        final String purpose;
        final long notBefore;
        final Long notAfter;
        final String rootId;
        final String signature;

        Endorsement(String kid, String publicKey, String purpose, long notBefore, Long notAfter, String rootId, String signature) {
            this.kid = kid;
            this.publicKey = publicKey;
            this.purpose = purpose;
            this.notBefore = notBefore;
            this.notAfter = notAfter;
            this.rootId = rootId;
            this.signature = signature;
        }
    }

    static final class Revoked {
        final String kid;
        final long revokedAt;

        Revoked(String kid, long revokedAt) {
            this.kid = kid;
            this.revokedAt = revokedAt;
        }
    }

    static final class Revocation {
        final long sequence;
        final long issuedAt;
        final List<Revoked> revoked;
        final String rootId;
        final String signature;

        Revocation(long sequence, long issuedAt, List<Revoked> revoked, String rootId, String signature) {
            this.sequence = sequence;
            this.issuedAt = issuedAt;
            this.revoked = revoked;
            this.rootId = rootId;
            this.signature = signature;
        }
    }

    static final class Window {
        final long notBefore;
        final Long notAfter;

        Window(long notBefore, Long notAfter) {
            this.notBefore = notBefore;
            this.notAfter = notAfter;
        }
    }

    /** A key trusted through endorsements: usable at {@code now} when one of its windows contains it. */
    static final class EndorsedKey {
        final Signatures.Key key;
        final String kid;
        final String publicKey;
        final List<Window> windows;

        EndorsedKey(Signatures.Key key, String kid, String publicKey, List<Window> windows) {
            this.key = key;
            this.kid = kid;
            this.publicKey = publicKey;
            this.windows = windows;
        }
    }

    /** What the SDK knows about revocations: the highest verified sequence, the revoked kids, the statement to persist. */
    static final class RevocationState {
        final long sequence;
        final Set<String> kids;
        final JsonValue doc;

        RevocationState(long sequence, Set<String> kids, JsonValue doc) {
            this.sequence = sequence;
            this.kids = kids;
            this.doc = doc;
        }
    }

    /** A JSON number that is an integer in 0 .. 2^53-1 (what JS {@code Number.isSafeInteger(v) && v >= 0} accepts); else null. */
    private static Long uint(JsonValue v) {
        if (!(v instanceof JsonValue.Num)) return null;
        double d = ((JsonValue.Num) v).value();
        if (Double.isNaN(d) || Double.isInfinite(d) || d != Math.floor(d) || d < 0.0 || d > MAX_SAFE) return null;
        return (long) d;
    }

    private static String str(JsonValue v) {
        return v instanceof JsonValue.Str ? ((JsonValue.Str) v).value() : null;
    }

    private static boolean matches(Pattern p, String s) {
        return s != null && p.matcher(s).matches();
    }

    /** null: no hint; {@link #INVALID}: present but not a valid id. */
    private static String rootId(JsonValue v) {
        if (v == JsonValue.UNDEFINED || v == JsonValue.NULL) return null;
        if (v instanceof JsonValue.Str && matches(KID, ((JsonValue.Str) v).value())) return ((JsonValue.Str) v).value();
        return INVALID;
    }

    /** Strict form check of an endorsement document; null when it is not a valid v1 endorsement. The signature is NOT checked. */
    static Endorsement parseEndorsement(JsonValue doc) {
        if (!(doc instanceof JsonValue.Obj) || !new JsonValue.Num(1).equals(doc.field("v")) || !"key-endorsement".equals(str(doc.field("type")))) return null;
        String kid = str(doc.field("kid"));
        String publicKey = str(doc.field("publicKey"));
        String purpose = str(doc.field("purpose"));
        Long notBefore = uint(doc.field("notBefore"));
        JsonValue notAfterV = doc.field("notAfter");
        String signature = str(doc.field("signature"));
        String rootId = rootId(doc.field("rootId"));
        if (!matches(KID, kid)) return null;
        if (!matches(B64_KEY, publicKey)) return null;
        if (!BUNDLE_SIGNING.equals(purpose)) return null;
        if (notBefore == null) return null;
        Long notAfter = null;
        if (notAfterV != JsonValue.NULL) {
            notAfter = uint(notAfterV);
            if (notAfter == null || notAfter < notBefore) return null;
        }
        if (!matches(B64_SIG, signature)) return null;
        if (rootId == INVALID) return null;
        return new Endorsement(kid, publicKey, BUNDLE_SIGNING, notBefore, notAfter, rootId, signature);
    }

    /** Strict form check of a revocation document (entries sorted by kid, unique); the signature is NOT checked. */
    static Revocation parseRevocation(JsonValue doc) {
        if (!(doc instanceof JsonValue.Obj) || !new JsonValue.Num(1).equals(doc.field("v")) || !"key-revocation".equals(str(doc.field("type")))) return null;
        Long sequence = uint(doc.field("sequence"));
        Long issuedAt = uint(doc.field("issuedAt"));
        JsonValue revoked = doc.field("revoked");
        String signature = str(doc.field("signature"));
        String rootId = rootId(doc.field("rootId"));
        if (sequence == null || sequence < 1 || issuedAt == null) return null;
        if (!(revoked instanceof JsonValue.Arr) || ((JsonValue.Arr) revoked).size() > MAX_REVOKED) return null;
        if (!matches(B64_SIG, signature) || rootId == INVALID) return null;
        List<Revoked> out = new ArrayList<>();
        for (JsonValue e : ((JsonValue.Arr) revoked).items()) {
            if (!(e instanceof JsonValue.Obj)) return null;
            String kid = str(e.field("kid"));
            Long at = uint(e.field("revokedAt"));
            if (!matches(KID, kid) || at == null) return null;
            // Sorted ascending in byte order, no duplicates (kids are ASCII, so UTF-16 order is byte order).
            if (!out.isEmpty() && out.get(out.size() - 1).kid.compareTo(kid) >= 0) return null;
            out.add(new Revoked(kid, at));
        }
        return new Revocation(sequence, issuedAt, out, rootId, signature);
    }

    static String endorsementMessage(Endorsement e) {
        return String.join("\n", ENDORSEMENT_CONTEXT, e.kid, e.publicKey, e.purpose, Long.toString(e.notBefore), e.notAfter == null ? "-" : Long.toString(e.notAfter));
    }

    static String revocationMessage(Revocation r) {
        StringBuilder sb = new StringBuilder(REVOCATION_CONTEXT).append('\n').append(r.sequence).append('\n').append(r.issuedAt).append('\n').append(r.revoked.size());
        for (Revoked e : r.revoked) sb.append('\n').append(e.kid).append(' ').append(e.revokedAt);
        return sb.toString();
    }

    /** Imports the embedded / configured root public keys. Malformed entries are skipped (an unusable root can never verify). */
    static List<Signatures.Key> importRoots(List<RootKey> roots) {
        List<Jwk> jwks = new ArrayList<>();
        for (RootKey r : roots) if (r != null && matches(B64_KEY, r.x())) jwks.add(Jwk.ed25519(r.x(), r.id()));
        return Signatures.importKeys(jwks);
    }

    /** True when one of {@code roots} (the hinted root first) verifies {@code signature} over {@code message}. Never throws. */
    private static boolean signedByRoot(List<Signatures.Key> roots, String rootId, String signature, String message) {
        byte[] sig = Signatures.base64UrlDecode(signature);
        if (sig == null || sig.length != 64) return false;
        byte[] data = message.getBytes(StandardCharsets.UTF_8);
        List<Signatures.Key> ordered = new ArrayList<>();
        if (rootId == null) ordered.addAll(roots);
        else {
            for (Signatures.Key k : roots) if (rootId.equals(k.kid)) ordered.add(k);
            for (Signatures.Key k : roots) if (!rootId.equals(k.kid)) ordered.add(k);
        }
        for (Signatures.Key k : ordered) {
            try {
                if (Ed25519.verify(k.raw, data, sig)) return true;
            } catch (RuntimeException ignored) {
                // try the next root
            }
        }
        return false;
    }

    /** The endorsement when it is well-formed and signed by one of {@code roots}; the validity window is checked separately. */
    static Endorsement verifyEndorsement(JsonValue doc, List<Signatures.Key> roots) {
        Endorsement e = parseEndorsement(doc);
        if (e == null || roots.isEmpty()) return null;
        return signedByRoot(roots, e.rootId, e.signature, endorsementMessage(e)) ? e : null;
    }

    /** The revocation when it is well-formed and signed by one of {@code roots}. */
    static Revocation verifyRevocation(JsonValue doc, List<Signatures.Key> roots) {
        Revocation r = parseRevocation(doc);
        if (r == null || roots.isEmpty()) return null;
        return signedByRoot(roots, r.rootId, r.signature, revocationMessage(r)) ? r : null;
    }

    /** True when {@code now} (unix seconds) is inside the window, allowing {@link #CLOCK_SKEW_SECONDS} at both ends. */
    static boolean inWindow(Window w, long now) {
        return now >= w.notBefore - CLOCK_SKEW_SECONDS && (w.notAfter == null || now <= w.notAfter + CLOCK_SKEW_SECONDS);
    }

    private static final class Entry {
        final String publicKey;
        final List<Window> windows = new ArrayList<>();
        boolean conflict;

        Entry(String publicKey) { this.publicKey = publicKey; }
    }

    /**
     * The keys that verified endorsements vouch for. A kid named with two different public keys is conflicted and dropped
     * (fail closed). Windows are kept so that validity is evaluated again at every use.
     */
    static List<EndorsedKey> endorsedKeys(List<JsonValue> docs, List<Signatures.Key> roots) {
        Map<String, Entry> byKid = new LinkedHashMap<>();
        int n = Math.min(docs.size(), MAX_ENDORSEMENTS);
        for (int i = 0; i < n; i++) {
            Endorsement e = verifyEndorsement(docs.get(i), roots);
            if (e == null) continue;
            Entry have = byKid.get(e.kid);
            if (have == null) {
                have = new Entry(e.publicKey);
                have.windows.add(new Window(e.notBefore, e.notAfter));
                byKid.put(e.kid, have);
            } else if (have.conflict) {
                continue;
            } else if (!have.publicKey.equals(e.publicKey)) {
                have.conflict = true;
            } else {
                have.windows.add(new Window(e.notBefore, e.notAfter));
            }
        }
        List<EndorsedKey> out = new ArrayList<>();
        for (Map.Entry<String, Entry> en : byKid.entrySet()) {
            if (en.getValue().conflict) continue;
            List<Signatures.Key> imported = Signatures.importKeys(List.of(Jwk.ed25519(en.getValue().publicKey, en.getKey())));
            if (imported.size() == 1) out.add(new EndorsedKey(imported.get(0), en.getKey(), en.getValue().publicKey, en.getValue().windows));
        }
        return out;
    }

    /**
     * The state after seeing {@code r}, or {@code held} unchanged when {@code r} is older than what was already seen (replay
     * of a shorter list). An equal or higher sequence is taken; the kids of earlier statements stay revoked within the session.
     */
    static RevocationState applyRevocation(RevocationState held, Revocation r, JsonValue doc) {
        if (held != null && r.sequence < held.sequence) return held;
        Set<String> kids = new HashSet<>();
        if (held != null) kids.addAll(held.kids);
        for (Revoked e : r.revoked) kids.add(e.kid);
        return new RevocationState(r.sequence, kids, doc);
    }

    /** The statement as it is persisted: only the members that are signed, plus the root hint. */
    static JsonValue.Obj revocationDoc(Revocation r) {
        List<JsonValue> items = new ArrayList<>();
        for (Revoked e : r.revoked) items.add(JsonValue.Obj.builder().put("kid", new JsonValue.Str(e.kid)).put("revokedAt", new JsonValue.Num(e.revokedAt)).build());
        JsonValue.Obj.Builder b = JsonValue.Obj.builder()
            .put("v", new JsonValue.Num(1))
            .put("type", new JsonValue.Str("key-revocation"))
            .put("sequence", new JsonValue.Num(r.sequence))
            .put("issuedAt", new JsonValue.Num(r.issuedAt))
            .put("revoked", new JsonValue.Arr(items));
        if (r.rootId != null) b.put("rootId", new JsonValue.Str(r.rootId));
        return b.put("signature", new JsonValue.Str(r.signature)).build();
    }
}

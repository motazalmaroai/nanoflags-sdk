package io.nanoflags.server;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

import io.nanoflags.server.engine.JsonValue;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.Test;

/**
 * Key endorsement (SDK bug 4) against the cross-language vectors of the JS SDK.
 *
 * <p>{@code src/test/resources/key-endorsement-v1.json} is a byte-for-byte copy of
 * {@code packages/sdk/test/vectors/key-endorsement-v1.json} (produced by {@code packages/sdk/scripts/gen-endorsement-vectors.mjs};
 * test keys derived from fixed public labels, never real). The copy is the contract: every SDK reaches the same outcomes for
 * the same cases. When the repository's file is reachable the copy is also checked for drift.
 * Specification: {@code docs/design/key-endorsement.md}.
 */
class EndorseVectorsTest {
    private static byte[] resource() throws IOException {
        try (InputStream in = EndorseVectorsTest.class.getResourceAsStream("/key-endorsement-v1.json")) {
            return in.readAllBytes();
        }
    }

    private final JsonValue vectors;
    private final long now;
    private final Map<String, String> rootX = new LinkedHashMap<>();

    EndorseVectorsTest() throws IOException {
        vectors = JsonValue.parse(resource());
        now = (long) ((JsonValue.Num) vectors.field("now")).value();
        JsonValue.Obj roots = (JsonValue.Obj) vectors.field("roots");
        for (String k : roots.keys()) rootX.put(k, ((JsonValue.Str) roots.get(k)).value());
    }

    private List<JsonValue> list(String name) { return ((JsonValue.Arr) vectors.field(name)).items(); }

    private static String str(JsonValue v, String k) { return ((JsonValue.Str) v.field(k)).value(); }

    private static boolean bool(JsonValue v, String k) { return ((JsonValue.Bool) v.field(k)).value(); }

    private List<Signatures.Key> roots(List<String> ids) {
        List<RootKey> out = new ArrayList<>();
        for (String id : ids) out.add(new RootKey(id, rootX.get(id)));
        return Endorse.importRoots(out);
    }

    private JsonValue named(String section, String name) {
        for (JsonValue c : list(section)) if (str(c, "name").equals(name)) return c.field("doc");
        throw new AssertionError("no case " + name);
    }

    private static List<String> strings(JsonValue arr) {
        List<String> out = new ArrayList<>();
        for (JsonValue v : ((JsonValue.Arr) arr).items()) out.add(((JsonValue.Str) v).value());
        return out;
    }

    @Test
    void theVectorFileIsTheOneOfTheJsSdk() throws IOException {
        File js = null;
        for (String p : new String[] {"../../packages/sdk/test/vectors/key-endorsement-v1.json", "../packages/sdk/test/vectors/key-endorsement-v1.json"}) {
            if (new File(p).isFile()) {
                js = new File(p);
                break;
            }
        }
        assumeTrue(js != null, "the JS SDK vectors are not reachable from this checkout");
        assertTrue(Arrays.equals(Files.readAllBytes(js.toPath()), resource()),
            "src/test/resources/key-endorsement-v1.json differs from the JS SDK file; copy it again");
    }

    @Test
    void theVectorFileHasTheExpectedShape() {
        assertEquals("nanoflags-key-endorsement-v1", str(vectors, "spec"));
        assertEquals(Endorse.CLOCK_SKEW_SECONDS, (long) ((JsonValue.Num) vectors.field("clockSkewSeconds")).value());
        assertEquals(22, list("endorsements").size());
        assertEquals(10, list("revocations").size());
        assertEquals(12, list("scenarios").size());
    }

    @Test
    void everyEndorsementCaseMatches() {
        List<Signatures.Key> roots = roots(List.of("primary", "backup"));
        assertEquals(2, roots.size());
        for (JsonValue c : list("endorsements")) {
            String name = str(c, "name");
            JsonValue expect = c.field("expect");
            JsonValue doc = c.field("doc");
            Endorse.Endorsement parsed = Endorse.parseEndorsement(doc);
            assertEquals(bool(expect, "form"), parsed != null, name + ": form");
            if (bool(expect, "rootVerified")) assertEquals(str(c, "message"), Endorse.endorsementMessage(parsed), name + ": message");
            Endorse.Endorsement verified = Endorse.verifyEndorsement(doc, roots);
            assertEquals(bool(expect, "rootVerified"), verified != null, name + ": rootVerified");
            if (verified != null) {
                assertEquals(bool(expect, "current"), Endorse.inWindow(new Endorse.Window(verified.notBefore, verified.notAfter), now), name + ": current");
            }
        }
    }

    @Test
    void everyRevocationCaseMatches() {
        List<Signatures.Key> roots = roots(List.of("primary", "backup"));
        for (JsonValue c : list("revocations")) {
            String name = str(c, "name");
            JsonValue expect = c.field("expect");
            JsonValue doc = c.field("doc");
            Endorse.Revocation parsed = Endorse.parseRevocation(doc);
            assertEquals(bool(expect, "form"), parsed != null, name + ": form");
            if (bool(expect, "rootVerified")) assertEquals(str(c, "message"), Endorse.revocationMessage(parsed), name + ": message");
            assertEquals(bool(expect, "rootVerified"), Endorse.verifyRevocation(doc, roots) != null, name + ": rootVerified");
        }
    }

    @Test
    void everyScenarioTrustsExactlyTheExpectedKeys() {
        for (JsonValue sc : list("scenarios")) {
            String name = str(sc, "name");
            long at = (long) ((JsonValue.Num) sc.field("now")).value();
            List<Signatures.Key> roots = roots(strings(sc.field("roots")));
            List<JsonValue> docs = new ArrayList<>();
            for (String n : strings(sc.field("endorsements"))) docs.add(named("endorsements", n));
            List<Endorse.EndorsedKey> keys = Endorse.endorsedKeys(docs, roots);
            Endorse.RevocationState state = null;
            for (String n : strings(sc.field("revocations"))) {
                JsonValue doc = named("revocations", n);
                Endorse.Revocation r = Endorse.verifyRevocation(doc, roots);
                if (r != null) state = Endorse.applyRevocation(state, r, Endorse.revocationDoc(r));
            }
            Map<String, String> trusted = new LinkedHashMap<>();
            for (Endorse.EndorsedKey k : keys) {
                if (state != null && state.kids.contains(k.kid)) continue;
                for (Endorse.Window w : k.windows) {
                    if (Endorse.inWindow(w, at)) {
                        trusted.put(k.kid, k.publicKey);
                        break;
                    }
                }
            }
            Map<String, String> expected = new LinkedHashMap<>();
            JsonValue.Obj eo = (JsonValue.Obj) sc.field("expectTrusted");
            for (String k : eo.keys()) expected.put(k, ((JsonValue.Str) eo.get(k)).value());
            assertEquals(expected, trusted, name);
        }
    }

    private static JsonValue with(JsonValue.Obj base, String key, JsonValue value) {
        JsonValue.Obj.Builder b = JsonValue.Obj.builder();
        for (String k : base.keys()) b.put(k, k.equals(key) ? value : base.get(k));
        if (!base.containsKey(key)) b.put(key, value);
        return b.build();
    }

    @Test
    void formChecksRefuseWhatTheSpecificationRefuses() {
        JsonValue.Obj good = (JsonValue.Obj) named("endorsements", "valid-primary");
        assertNotNull(Endorse.parseEndorsement(good));
        assertNotNull(Endorse.parseEndorsement(with(good, "extra", new JsonValue.Num(1))), "unknown members are ignored");
        Object[][] bad = {
            {"kid", new JsonValue.Num(5)}, {"publicKey", JsonValue.NULL}, {"purpose", JsonValue.UNDEFINED}, {"notBefore", new JsonValue.Str("1")},
            {"notBefore", new JsonValue.Num(1.5)}, {"notBefore", new JsonValue.Num(-1)}, {"notBefore", new JsonValue.Num(9007199254740992.0)},
            {"notAfter", new JsonValue.Str("x")}, {"signature", new JsonValue.Str("short")}, {"rootId", new JsonValue.Num(7)},
            {"rootId", new JsonValue.Str("a b")}, {"kid", new JsonValue.Str("k2\n")},
        };
        for (Object[] b : bad) assertNull(Endorse.parseEndorsement(with(good, (String) b[0], (JsonValue) b[1])), b[0] + "=" + b[1]);
        assertNull(Endorse.parseEndorsement(JsonValue.NULL));
        assertNull(Endorse.parseEndorsement(new JsonValue.Arr(List.of(good))));
        assertNull(Endorse.parseEndorsement(new JsonValue.Str("{}")));

        JsonValue.Obj rev = (JsonValue.Obj) named("revocations", "revokes-k1-k2-seq3");
        assertNotNull(Endorse.parseRevocation(rev));
        List<JsonValue> entries = new ArrayList<>(((JsonValue.Arr) rev.get("revoked")).items());
        List<JsonValue> reversed = new ArrayList<>(entries);
        java.util.Collections.reverse(reversed);
        assertNull(Endorse.parseRevocation(with(rev, "revoked", new JsonValue.Arr(reversed))));
        assertNull(Endorse.parseRevocation(with(rev, "revoked", new JsonValue.Str("k1"))));
        JsonValue entry = JsonValue.Obj.builder().put("kid", new JsonValue.Str("k")).put("revokedAt", new JsonValue.Num(1)).build();
        List<JsonValue> many = new ArrayList<>();
        for (int i = 0; i < 1025; i++) many.add(entry);
        assertNull(Endorse.parseRevocation(with(rev, "revoked", new JsonValue.Arr(many))));
    }

    @Test
    void revocationStateKeepsTheNewestAndNeverUnrevokes() {
        Endorse.RevocationState s1 = Endorse.applyRevocation(null, mk(5, "a", "b"), new JsonValue.Str("d5"));
        assertSame(s1, Endorse.applyRevocation(s1, mk(2, "a"), new JsonValue.Str("d2")), "an older sequence changes nothing");
        Endorse.RevocationState equal = Endorse.applyRevocation(s1, mk(5, "c"), new JsonValue.Str("d5b"));
        assertEquals(5, equal.sequence);
        assertEquals(Set.of("a", "b", "c"), equal.kids);
        Endorse.RevocationState newer = Endorse.applyRevocation(equal, mk(7), new JsonValue.Str("d7"));
        assertEquals(7, newer.sequence);
        assertEquals(Set.of("a", "b", "c"), newer.kids);
        assertEquals(new JsonValue.Str("d7"), newer.doc);
    }

    private static Endorse.Revocation mk(long seq, String... kids) {
        List<Endorse.Revoked> list = new ArrayList<>();
        for (String k : kids) list.add(new Endorse.Revoked(k, 1));
        return new Endorse.Revocation(seq, 1, list, null, "");
    }

    @Test
    void theEmbeddedRootListIsEmptyUntilTheOwnerGeneratesTheRoots() {
        // If this fails because roots were embedded: that is the intended change. Update this test, and make sure the
        // primary AND the backup root are both present and that the edge serves endorsements (RUNBOOK, "Root keys").
        assertEquals(List.of(), NanoFlagsOptions.ROOT_PUBLIC_KEYS);
        assertEquals(false, NanoFlagsOptions.ROOT_KEYS_EMBEDDED);
    }
}

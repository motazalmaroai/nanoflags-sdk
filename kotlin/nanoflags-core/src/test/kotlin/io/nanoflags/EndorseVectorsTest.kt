package io.nanoflags

import io.nanoflags.engine.JsonValue
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File

/**
 * Key endorsement (SDK bug 4) against the cross-language vectors of the JS SDK.
 *
 * `src/test/resources/key-endorsement-v1.json` is a byte-for-byte copy of `packages/sdk/test/vectors/key-endorsement-v1.json`
 * of the NanoFlags monorepo (produced by `packages/sdk/scripts/gen-endorsement-vectors.mjs`; test keys derived from fixed
 * public labels, never real). The copy is the contract: every SDK reaches the same outcomes for the same cases. When the
 * monorepo file is reachable (this module inside the monorepo) the copy is also checked for drift.
 * Specification: `docs/design/key-endorsement.md`.
 */
class EndorseVectorsTest {
    private val vectors: JsonValue = JsonValue.parse(javaClass.getResourceAsStream("/key-endorsement-v1.json")!!.readBytes())
    private val now: Long = (vectors.field("now") as JsonValue.Num).value.toLong()
    private val rootX: Map<String, String> = (vectors.field("roots") as JsonValue.Obj).let { o -> o.keys.associateWith { (o[it] as JsonValue.Str).value } }

    private fun list(name: String): List<JsonValue> = (vectors.field(name) as JsonValue.Arr).items
    private fun str(v: JsonValue, k: String) = (v.field(k) as JsonValue.Str).value
    private fun bool(v: JsonValue, k: String) = (v.field(k) as JsonValue.Bool).value
    private fun roots(ids: List<String>): List<PublicKey> = Endorse.importRoots(ids.map { RootKey(it, rootX.getValue(it)) })
    private fun named(section: String, name: String): JsonValue = list(section).first { str(it, "name") == name }.field("doc")

    @Test
    fun theVectorFileIsTheOneOfTheJsSdk() {
        val js = listOf("../../sdk/test/vectors/key-endorsement-v1.json", "../../packages/sdk/test/vectors/key-endorsement-v1.json").map(::File).firstOrNull { it.isFile }
        assumeTrue("the JS SDK vectors are not reachable from this checkout", js != null)
        assertTrue("src/test/resources/key-endorsement-v1.json differs from the JS SDK file; copy it again", js!!.readBytes().contentEquals(javaClass.getResourceAsStream("/key-endorsement-v1.json")!!.readBytes()))
    }

    @Test
    fun theVectorFileHasTheExpectedShape() {
        assertEquals("nanoflags-key-endorsement-v1", str(vectors, "spec"))
        assertEquals(Endorse.CLOCK_SKEW_SECONDS, (vectors.field("clockSkewSeconds") as JsonValue.Num).value.toLong())
        assertEquals(22, list("endorsements").size)
        assertEquals(10, list("revocations").size)
        assertEquals(12, list("scenarios").size)
    }

    @Test
    fun everyEndorsementCaseMatches() {
        val roots = roots(listOf("primary", "backup"))
        assertEquals(2, roots.size)
        for (c in list("endorsements")) {
            val name = str(c, "name")
            val expect = c.field("expect")
            val doc = c.field("doc")
            val parsed = Endorse.parseEndorsement(doc)
            assertEquals("$name: form", bool(expect, "form"), parsed != null)
            if (bool(expect, "rootVerified")) assertEquals("$name: message", str(c, "message"), Endorse.endorsementMessage(parsed!!))
            val verified = Endorse.verifyEndorsement(doc, roots)
            assertEquals("$name: rootVerified", bool(expect, "rootVerified"), verified != null)
            if (verified != null) {
                assertEquals("$name: current", bool(expect, "current"), Endorse.inWindow(Endorse.Window(verified.notBefore, verified.notAfter), now))
            }
        }
    }

    @Test
    fun everyRevocationCaseMatches() {
        val roots = roots(listOf("primary", "backup"))
        for (c in list("revocations")) {
            val name = str(c, "name")
            val expect = c.field("expect")
            val doc = c.field("doc")
            val parsed = Endorse.parseRevocation(doc)
            assertEquals("$name: form", bool(expect, "form"), parsed != null)
            if (bool(expect, "rootVerified")) assertEquals("$name: message", str(c, "message"), Endorse.revocationMessage(parsed!!))
            assertEquals("$name: rootVerified", bool(expect, "rootVerified"), Endorse.verifyRevocation(doc, roots) != null)
        }
    }

    @Test
    fun everyScenarioTrustsExactlyTheExpectedKeys() {
        for (sc in list("scenarios")) {
            val name = str(sc, "name")
            val at = (sc.field("now") as JsonValue.Num).value.toLong()
            val roots = roots((sc.field("roots") as JsonValue.Arr).items.map { (it as JsonValue.Str).value })
            val docs = (sc.field("endorsements") as JsonValue.Arr).items.map { named("endorsements", (it as JsonValue.Str).value) }
            val keys = Endorse.endorsedKeys(docs, roots)
            var state: Endorse.RevocationState? = null
            for (n in (sc.field("revocations") as JsonValue.Arr).items) {
                val doc = named("revocations", (n as JsonValue.Str).value)
                val r = Endorse.verifyRevocation(doc, roots)
                if (r != null) state = Endorse.applyRevocation(state, r, Endorse.revocationDoc(r))
            }
            val trusted = LinkedHashMap<String, String>()
            for (k in keys) if (state?.kids?.contains(k.kid) != true && k.windows.any { Endorse.inWindow(it, at) }) trusted[k.kid] = k.publicKey
            val expected = (sc.field("expectTrusted") as JsonValue.Obj).let { o -> o.keys.associateWith { (o[it] as JsonValue.Str).value } }
            assertEquals(name, expected, trusted)
        }
    }

    @Test
    fun formChecksRefuseWhatTheSpecificationRefuses() {
        val good = named("endorsements", "valid-primary") as JsonValue.Obj
        fun with(k: String, v: JsonValue): JsonValue = JsonValue.Obj.Builder().also { b -> good.keys.forEach { key -> b.put(key, if (key == k) v else good[key]!!) }; if (k !in good.keys) b.put(k, v) }.build()
        assertNotNull(Endorse.parseEndorsement(good))
        assertNotNull("unknown members are ignored", Endorse.parseEndorsement(with("extra", JsonValue.Num(1.0))))
        for ((k, v) in listOf(
            "kid" to JsonValue.Num(5.0), "publicKey" to JsonValue.Null, "purpose" to JsonValue.Undefined, "notBefore" to JsonValue.Str("1"),
            "notBefore" to JsonValue.Num(1.5), "notBefore" to JsonValue.Num(-1.0), "notBefore" to JsonValue.Num(9007199254740992.0), "notAfter" to JsonValue.Str("x"),
            "signature" to JsonValue.Str("short"), "rootId" to JsonValue.Num(7.0), "rootId" to JsonValue.Str("a b"), "kid" to JsonValue.Str("k2\n"),
        )) assertNull("$k=$v", Endorse.parseEndorsement(with(k, v)))
        assertNull(Endorse.parseEndorsement(JsonValue.Null))
        assertNull(Endorse.parseEndorsement(JsonValue.Arr(listOf(good))))
        assertNull(Endorse.parseEndorsement(JsonValue.Str("{}")))
        val rev = named("revocations", "revokes-k1-k2-seq3") as JsonValue.Obj
        assertNotNull(Endorse.parseRevocation(rev))
        val entries = (rev["revoked"] as JsonValue.Arr).items
        fun revWith(k: String, v: JsonValue): JsonValue = JsonValue.Obj.Builder().also { b -> rev.keys.forEach { key -> b.put(key, if (key == k) v else rev[key]!!) } }.build()
        assertNull(Endorse.parseRevocation(revWith("revoked", JsonValue.Arr(entries.reversed()))))
        assertNull(Endorse.parseRevocation(revWith("revoked", JsonValue.Str("k1"))))
        val entry = JsonValue.Obj.of("kid" to JsonValue.Str("k"), "revokedAt" to JsonValue.Num(1.0))
        assertNull(Endorse.parseRevocation(revWith("revoked", JsonValue.Arr(List(1025) { entry }))))
    }

    @Test
    fun revocationStateKeepsTheNewestAndNeverUnrevokes() {
        fun mk(seq: Long, kids: List<String>) = Endorse.Revocation(seq, 1, kids.map { Endorse.Revoked(it, 1) }, null, "")
        val s1 = Endorse.applyRevocation(null, mk(5, listOf("a", "b")), JsonValue.Str("d5"))
        assertTrue("an older sequence changes nothing", Endorse.applyRevocation(s1, mk(2, listOf("a")), JsonValue.Str("d2")) === s1)
        val equal = Endorse.applyRevocation(s1, mk(5, listOf("c")), JsonValue.Str("d5b"))
        assertEquals(5L, equal.sequence)
        assertEquals(setOf("a", "b", "c"), equal.kids)
        val newer = Endorse.applyRevocation(equal, mk(7, emptyList()), JsonValue.Str("d7"))
        assertEquals(7L, newer.sequence)
        assertEquals(setOf("a", "b", "c"), newer.kids)
        assertEquals(JsonValue.Str("d7"), newer.doc)
    }

    @Test
    fun theEmbeddedRootsAreTheRealPrimaryAndBackup() {
        // Public keys only. Rotating a root means a new SDK release and an update of this test.
        assertEquals(
            listOf(
                RootKey("primary", "2jtTNnUyjrrS52Q5vpwuGsehWMJivIm9cG0qjKlXDCU"),
                RootKey("backup", "3bsw7jg15wNm8tSxayC0vpqPlDkB3fc6lpKp4JUsjTo"),
            ),
            ROOT_PUBLIC_KEYS,
        )
        assertEquals(true, ROOT_KEYS_EMBEDDED)
    }
}

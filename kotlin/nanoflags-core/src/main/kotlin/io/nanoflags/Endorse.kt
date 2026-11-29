package io.nanoflags

import io.nanoflags.engine.JsonValue
import org.bouncycastle.crypto.signers.Ed25519Signer

/**
 * Key endorsements and revocations (SDK bug 4). Specification: `docs/design/key-endorsement.md`; the reference is the
 * JS SDK (`packages/sdk/src/endorse.ts`) and both are tested against the same vectors.
 *
 * An offline ROOT key signs "kid K is public key P, for bundle signing, valid A..B" (endorsement) or "these kids are
 * revoked" (revocation, with a sequence number). The SDK trusts a key it learned from `GET /v1/keys` only through such
 * a statement. Only PUBLIC keys are handled here.
 */
internal object Endorse {
    const val ENDORSEMENT_CONTEXT = "nanoflags-key-endorsement-v1"
    const val REVOCATION_CONTEXT = "nanoflags-key-revocation-v1"

    /** Clock skew allowed at both ends of a validity window, in seconds. */
    const val CLOCK_SKEW_SECONDS = 300L
    const val BUNDLE_SIGNING = "bundle-signing"
    const val MAX_ENDORSEMENTS = 64
    const val MAX_REVOKED = 1024

    private val KID = Regex("[A-Za-z0-9._-]{1,64}")
    private val B64_KEY = Regex("[A-Za-z0-9_-]{43}")
    private val B64_SIG = Regex("[A-Za-z0-9_-]{86}")

    /** 2^53 - 1, the largest integer JS (and so the signer) represents exactly. */
    private const val MAX_SAFE = 9007199254740991.0

    class Endorsement(
        val kid: String,
        val publicKey: String,
        val purpose: String,
        val notBefore: Long,
        val notAfter: Long?,
        val rootId: String?,
        val signature: String,
    )

    class Revoked(val kid: String, val revokedAt: Long)

    class Revocation(
        val sequence: Long,
        val issuedAt: Long,
        val revoked: List<Revoked>,
        val rootId: String?,
        val signature: String,
    )

    class Window(val notBefore: Long, val notAfter: Long?)

    /** A key trusted through endorsements: usable at `now` when one of its windows contains it. */
    class EndorsedKey(val key: PublicKey, val kid: String, val publicKey: String, val windows: List<Window>)

    /** What the SDK knows about revocations: the highest verified sequence, the revoked kids, the statement to persist. */
    class RevocationState(val sequence: Long, val kids: Set<String>, val doc: JsonValue)

    /** A JSON number that is an integer in 0 .. 2^53-1 (what JS `Number.isSafeInteger(v) && v >= 0` accepts). */
    private fun uint(v: JsonValue): Long? {
        if (v !is JsonValue.Num) return null
        val d = v.value
        if (d.isNaN() || d.isInfinite() || d != Math.floor(d) || d < 0.0 || d > MAX_SAFE) return null
        return d.toLong()
    }

    private fun str(v: JsonValue): String? = (v as? JsonValue.Str)?.value

    /** `null`: no hint (absent or null); `Invalid`: present but not a valid id. */
    private object Invalid

    private fun rootId(v: JsonValue): Any? = when (v) {
        JsonValue.Undefined, JsonValue.Null -> null
        is JsonValue.Str -> if (KID.matches(v.value)) v.value else Invalid
        else -> Invalid
    }

    /** Strict form check of an endorsement document; `null` when it is not a valid v1 endorsement. The signature is NOT checked. */
    fun parseEndorsement(doc: JsonValue): Endorsement? {
        if (doc !is JsonValue.Obj || doc.field("v") != JsonValue.Num(1.0) || str(doc.field("type")) != "key-endorsement") return null
        val kid = str(doc.field("kid"))
        val publicKey = str(doc.field("publicKey"))
        val purpose = doc.field("purpose")
        val notBefore = uint(doc.field("notBefore"))
        val notAfterV = doc.field("notAfter")
        val signature = str(doc.field("signature"))
        val rootId = rootId(doc.field("rootId"))
        if (kid == null || !KID.matches(kid)) return null
        if (publicKey == null || !B64_KEY.matches(publicKey)) return null
        if (str(purpose) != BUNDLE_SIGNING) return null
        if (notBefore == null) return null
        var notAfter: Long? = null
        if (notAfterV != JsonValue.Null) {
            notAfter = uint(notAfterV)
            if (notAfter == null || notAfter < notBefore) return null
        }
        if (signature == null || !B64_SIG.matches(signature)) return null
        if (rootId === Invalid) return null
        return Endorsement(kid, publicKey, BUNDLE_SIGNING, notBefore, notAfter, rootId as String?, signature)
    }

    /** Strict form check of a revocation document (entries sorted by kid, unique); the signature is NOT checked. */
    fun parseRevocation(doc: JsonValue): Revocation? {
        if (doc !is JsonValue.Obj || doc.field("v") != JsonValue.Num(1.0) || str(doc.field("type")) != "key-revocation") return null
        val sequence = uint(doc.field("sequence"))
        val issuedAt = uint(doc.field("issuedAt"))
        val revoked = doc.field("revoked")
        val signature = str(doc.field("signature"))
        val rootId = rootId(doc.field("rootId"))
        if (sequence == null || sequence < 1 || issuedAt == null) return null
        if (revoked !is JsonValue.Arr || revoked.items.size > MAX_REVOKED) return null
        if (signature == null || !B64_SIG.matches(signature) || rootId === Invalid) return null
        val out = ArrayList<Revoked>(revoked.items.size)
        for (e in revoked.items) {
            if (e !is JsonValue.Obj) return null
            val kid = str(e.field("kid"))
            val at = uint(e.field("revokedAt"))
            if (kid == null || !KID.matches(kid) || at == null) return null
            // Sorted ascending in byte order, no duplicates (kids are ASCII, so UTF-16 order is byte order).
            if (out.isNotEmpty() && out.last().kid >= kid) return null
            out.add(Revoked(kid, at))
        }
        return Revocation(sequence, issuedAt, out, rootId as String?, signature)
    }

    fun endorsementMessage(e: Endorsement): String =
        listOf(ENDORSEMENT_CONTEXT, e.kid, e.publicKey, e.purpose, e.notBefore.toString(), e.notAfter?.toString() ?: "-").joinToString("\n")

    fun revocationMessage(r: Revocation): String =
        (listOf(REVOCATION_CONTEXT, r.sequence.toString(), r.issuedAt.toString(), r.revoked.size.toString()) + r.revoked.map { "${it.kid} ${it.revokedAt}" }).joinToString("\n")

    /** Imports the embedded / configured root public keys. Malformed entries are skipped (an unusable root can never verify). */
    fun importRoots(roots: List<RootKey>): List<PublicKey> =
        roots.filter { B64_KEY.matches(it.x) }.flatMap { Signatures.importKeys(listOf(Jwk("OKP", "Ed25519", it.x, it.id))) }

    /** True when one of [roots] (the hinted root first) verifies [signature] over [message]. Never throws. */
    private fun signedByRoot(roots: List<PublicKey>, rootId: String?, signature: String, message: String): Boolean {
        val sig = Signatures.base64UrlDecode(signature) ?: return false
        if (sig.size != 64) return false
        val data = message.toByteArray(Charsets.UTF_8)
        val ordered = if (rootId == null) roots else roots.filter { it.kid == rootId } + roots.filter { it.kid != rootId }
        for (r in ordered) {
            try {
                val s = Ed25519Signer()
                s.init(false, r.key)
                s.update(data, 0, data.size)
                if (s.verifySignature(sig)) return true
            } catch (_: RuntimeException) {
                // try the next root
            }
        }
        return false
    }

    /** The endorsement when it is well-formed and signed by one of [roots]; the validity window is checked separately. */
    fun verifyEndorsement(doc: JsonValue, roots: List<PublicKey>): Endorsement? {
        val e = parseEndorsement(doc)
        if (e == null || roots.isEmpty()) return null
        return if (signedByRoot(roots, e.rootId, e.signature, endorsementMessage(e))) e else null
    }

    /** The revocation when it is well-formed and signed by one of [roots]. */
    fun verifyRevocation(doc: JsonValue, roots: List<PublicKey>): Revocation? {
        val r = parseRevocation(doc)
        if (r == null || roots.isEmpty()) return null
        return if (signedByRoot(roots, r.rootId, r.signature, revocationMessage(r))) r else null
    }

    /** True when [now] (unix seconds) is inside the window, allowing [CLOCK_SKEW_SECONDS] at both ends. */
    fun inWindow(w: Window, now: Long): Boolean =
        now >= w.notBefore - CLOCK_SKEW_SECONDS && (w.notAfter == null || now <= w.notAfter + CLOCK_SKEW_SECONDS)

    /**
     * The keys that verified endorsements vouch for. A kid named with two different public keys is conflicted and dropped
     * (fail closed). Windows are kept so that validity is evaluated again at every use.
     */
    fun endorsedKeys(docs: List<JsonValue>, roots: List<PublicKey>): List<EndorsedKey> {
        class Entry(val publicKey: String, val windows: MutableList<Window>)
        val byKid = LinkedHashMap<String, Entry?>() // null value = conflict
        for (doc in docs.take(MAX_ENDORSEMENTS)) {
            val e = verifyEndorsement(doc, roots) ?: continue
            if (byKid.containsKey(e.kid)) {
                val have = byKid[e.kid] ?: continue
                if (have.publicKey != e.publicKey) byKid[e.kid] = null else have.windows.add(Window(e.notBefore, e.notAfter))
            } else {
                byKid[e.kid] = Entry(e.publicKey, mutableListOf(Window(e.notBefore, e.notAfter)))
            }
        }
        val out = ArrayList<EndorsedKey>()
        for ((kid, v) in byKid) {
            if (v == null) continue
            val imported = Signatures.importKeys(listOf(Jwk("OKP", "Ed25519", v.publicKey, kid)))
            if (imported.size == 1) out.add(EndorsedKey(imported[0], kid, v.publicKey, v.windows))
        }
        return out
    }

    /**
     * The state after seeing [r], or [held] unchanged when [r] is older than what was already seen (replay of a shorter
     * list). An equal or higher sequence is taken; the kids of earlier statements stay revoked within the session.
     */
    fun applyRevocation(held: RevocationState?, r: Revocation, doc: JsonValue): RevocationState {
        if (held != null && r.sequence < held.sequence) return held
        val kids = HashSet<String>(held?.kids ?: emptySet())
        for (e in r.revoked) kids.add(e.kid)
        return RevocationState(r.sequence, kids, doc)
    }

    /** The statement as it is persisted: only the members that are signed, plus the root hint. */
    fun revocationDoc(r: Revocation): JsonValue.Obj {
        val b = JsonValue.Obj.Builder()
            .put("v", JsonValue.Num(1.0))
            .put("type", JsonValue.Str("key-revocation"))
            .put("sequence", JsonValue.Num(r.sequence.toDouble()))
            .put("issuedAt", JsonValue.Num(r.issuedAt.toDouble()))
            .put("revoked", JsonValue.Arr(r.revoked.map { JsonValue.Obj.of("kid" to JsonValue.Str(it.kid), "revokedAt" to JsonValue.Num(it.revokedAt.toDouble())) }))
        if (r.rootId != null) b.put("rootId", JsonValue.Str(r.rootId))
        return b.put("signature", JsonValue.Str(r.signature)).build()
    }
}

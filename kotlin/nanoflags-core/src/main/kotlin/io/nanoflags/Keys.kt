package io.nanoflags

import io.nanoflags.engine.InvalidJsonException
import io.nanoflags.engine.JsonValue
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okhttp3.Request

/** Effective verification settings and the key cache. */
internal class Verifier private constructor(
    private val client: NanoFlags,
    private val base: List<PublicKey>,
    val require: Boolean,
    private val refetch: Boolean,
    /** Endorsement roots; empty = the check is off and keys from `/v1/keys` are trusted without an endorsement (the official edge gets the embedded roots). */
    private val roots: List<RootKey> = emptyList(),
) {
    private val mutex = Mutex()
    private var fetched: List<Endorse.EndorsedKey> = emptyList()
    private var fetchedPlain: List<PublicKey> = emptyList()
    private var fetchedAt = 0L

    /** Whether a fetched key needs a root-signed endorsement (docs/design/key-endorsement.md). */
    private val endorsing = roots.isNotEmpty()
    private val rootKeys: List<PublicKey> by lazy { Endorse.importRoots(roots) }

    /** Highest verified revocation statement (kept in memory and persisted with the bundle when there is a store). */
    @Volatile private var revocation: Endorse.RevocationState? = null
    private var revalidateAt = 0L
    @Volatile private var revalidating = false

    /** Clock in milliseconds (tests replace it to move through validity windows). */
    @Volatile internal var clock: () -> Long = System::currentTimeMillis

    companion object {
        const val KEYS_REFETCH_MS = 60_000L

        /** With endorsement checking on, `/v1/keys` is reloaded in the background this often while a fetched key is in use (to learn revocations). */
        const val KEYS_REVALIDATE_MS = 3_600_000L

        fun create(o: VerifyOptions?, official: Boolean, client: NanoFlags): Verifier? {
            if (o == null) return if (official) Verifier(client, Signatures.importKeys(OFFICIAL_SIGNING_KEYS), require = true, refetch = true, roots = ROOT_PUBLIC_KEYS) else null
            if (o.disabled) return null
            val require = o.require ?: official
            // `endorsementRoots` (even empty) wins; else the embedded roots count for the official edge only.
            val roots = o.endorsementRoots ?: if (official) ROOT_PUBLIC_KEYS else emptyList()
            return when {
                o.publicKeys.isNotEmpty() -> {
                    require(o.publicKeys.all { it.isPublicEd25519 }) { "VerifyOptions.publicKeys must contain public Ed25519 JWKs only (no private keys)." }
                    Verifier(client, Signatures.importKeys(o.publicKeys), require, o.fetchKeys, roots)
                }
                o.fetchKeys || !official -> Verifier(client, emptyList(), require, refetch = true, roots = roots)
                else -> Verifier(client, Signatures.importKeys(OFFICIAL_SIGNING_KEYS), require, refetch = true, roots = roots)
            }
        }
    }

    /**
     * Keys to verify a signature by [kid] with: the pinned or embedded keys plus those fetched from `/v1/keys`. With
     * refetch, a key id that none of them has (rotation) loads `/v1/keys` once — again at most once a minute.
     */
    suspend fun keysFor(kid: String?): List<PublicKey> {
        if (!refetch) return base
        return mutex.withLock {
            val known = all()
            if (endorsing && fetched.isNotEmpty()) maybeRevalidate()
            if (known.isNotEmpty() && (kid == null || known.any { it.kid == kid })) return@withLock known
            if (fetchedAt != 0L && clock() - fetchedAt < KEYS_REFETCH_MS) return@withLock known
            try {
                reload()
                all()
            } catch (e: Exception) {
                if (e is kotlinx.coroutines.CancellationException) throw e
                // Without any key the bundle cannot be checked. With the embedded keys the failed reload counts as
                // this minute's reload, so a bad key id cannot make every request ask for keys.
                if (base.isEmpty()) throw e
                fetchedAt = clock()
                known
            }
        }
    }

    /** Pinned or embedded keys, plus the fetched ones that are usable now (not endorsement-checked, or endorsed and not revoked). */
    private fun all(): List<PublicKey> {
        if (!endorsing) return base + fetchedPlain
        val now = clock() / 1000
        val revoked = revocation?.kids.orEmpty()
        return base + fetched.filter { it.kid !in revoked && it.windows.any { w -> Endorse.inWindow(w, now) } }.map { it.key }
    }

    private suspend fun reload() {
        val r = fetch()
        fetched = r.endorsed
        fetchedPlain = r.plain
        fetchedAt = clock()
    }

    /** Learns newer revocations without making this verification wait for the network; a failure is retried after a minute. */
    private fun maybeRevalidate() {
        val now = clock()
        if (revalidating || now - fetchedAt <= KEYS_REVALIDATE_MS || now - revalidateAt <= KEYS_REFETCH_MS) return
        revalidateAt = now
        revalidating = true
        client.scope.launch {
            try {
                mutex.withLock { reload() }
            } catch (e: Exception) {
                if (e is kotlinx.coroutines.CancellationException) throw e
                // the next verification retries after a minute
            } finally {
                revalidating = false
            }
        }
    }

    /** The statement to persist with the bundle, or `null`. */
    fun persistedRevocation(): JsonValue? = revocation?.doc

    /**
     * Takes a revocation statement into account when a root signed it and it is not older than the one already held.
     * [save]: write the store again when the held statement changed (not while restoring from it).
     */
    fun noteRevocation(doc: JsonValue, save: Boolean) {
        if (!endorsing || doc === JsonValue.Undefined || doc === JsonValue.Null) return
        try {
            val r = Endorse.verifyRevocation(doc, rootKeys)
            val held = revocation
            if (r == null || (held != null && r.sequence < held.sequence)) return // unsigned, malformed, or a replay of an older list
            val next = Endorse.applyRevocation(held, r, Endorse.revocationDoc(r))
            revocation = next
            if (save && next !== held) client.persistCurrent()
        } catch (_: RuntimeException) {
            // an unusable statement is ignored
        }
    }

    private class Fetched(val endorsed: List<Endorse.EndorsedKey>, val plain: List<PublicKey>)

    private suspend fun fetch(): Fetched {
        // Public endpoint: the SDK key is deliberately not sent.
        val req = Request.Builder().url(client.baseUrl + "/v1/keys").header("User-Agent", client.userAgent).get().build()
        val (code, bytes) = client.http.newCall(req).await().use { it.code to (if (it.code == 200) it.bodyBytes(1L shl 20) else null) }
        if (code != 200) throw NanoFlagsException(ErrorCode.SIGNATURE, "Signing keys request failed with HTTP $code.", code)
        val body = try {
            JsonValue.parse(bytes ?: throw NanoFlagsException(ErrorCode.SIGNATURE, "The signing keys response is too large."))
        } catch (_: InvalidJsonException) {
            throw NanoFlagsException(ErrorCode.SIGNATURE, "Invalid signing keys response.")
        }
        if (endorsing) {
            // Nothing in `keys` is trusted on its own: only (kid, public key) pairs a root has endorsed, and only until revoked.
            noteRevocation(body.field("revocation"), true)
            val docs = (body.field("endorsements") as? JsonValue.Arr)?.items.orEmpty()
            val trusted = Endorse.endorsedKeys(docs, rootKeys)
            if (trusted.isEmpty()) throw NanoFlagsException(ErrorCode.SIGNATURE, "The edge returned no endorsed signing keys.")
            return Fetched(trusted, emptyList())
        }
        val list = (body.field("keys") as? JsonValue.Arr)?.items.orEmpty().mapNotNull { Jwk.fromJson(it) }
        val keys = Signatures.importKeys(list)
        if (keys.isEmpty()) throw NanoFlagsException(ErrorCode.SIGNATURE, "The edge returned no usable signing keys.")
        return Fetched(emptyList(), keys)
    }
}

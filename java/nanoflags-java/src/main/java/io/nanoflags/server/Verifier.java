package io.nanoflags.server;

import io.nanoflags.server.engine.InvalidJsonException;
import io.nanoflags.server.engine.JsonValue;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.function.LongSupplier;

/** The effective verification settings and the key cache. */
final class Verifier {
    static final long KEYS_REFETCH_INTERVAL_NANOS = 60_000_000_000L;
    /** With endorsement checking on, {@code /v1/keys} is reloaded in the background this often while a fetched key is in use (to learn revocations). */
    static final long KEYS_REVALIDATE_MILLIS = 3_600_000L;
    private static final long KEYS_REFETCH_MILLIS = 60_000L;

    private final NanoFlagsClient c;
    private final List<Signatures.Key> base;
    final boolean require;
    private final boolean refetch;

    private final Object lock = new Object();
    private List<Signatures.Key> fetched = new ArrayList<>();
    private long fetchedAt; // System.nanoTime(); 0 = never
    private boolean everFetched;

    /** Endorsement roots; empty = the check is off and keys from /v1/keys are trusted as before. */
    private final List<RootKey> roots;
    private final boolean endorsing;
    private volatile List<Signatures.Key> rootKeys;
    /** Fetched keys when endorsement checking is on (windows are evaluated again at every use). */
    private List<Endorse.EndorsedKey> fetchedEndorsed = new ArrayList<>();
    private volatile Endorse.RevocationState revocation;
    private long fetchedAtMillis;
    private long revalidateAtMillis;
    private volatile boolean revalidating;
    /** Wall clock in milliseconds (tests replace it to move through validity windows). */
    volatile LongSupplier clock = System::currentTimeMillis;

    private Verifier(NanoFlagsClient c, List<Signatures.Key> base, boolean require, boolean refetch, List<RootKey> roots) {
        this.c = c;
        this.base = base;
        this.require = require;
        this.refetch = refetch;
        this.roots = roots;
        this.endorsing = !roots.isEmpty();
    }

    /** Null when verification is off. */
    static Verifier create(NanoFlagsClient c, List<NanoFlagsException> errors) {
        NanoFlagsOptions cfg = c.cfg;
        boolean official = NanoFlagsOptions.OFFICIAL_EDGE_URL.equals(cfg.baseUrl);
        if (cfg.verifySet && cfg.verify == null) return null;
        if (!cfg.verifySet) {
            if (!official) return null;
            return new Verifier(c, Signatures.importKeys(NanoFlagsOptions.OFFICIAL_SIGNING_KEYS), true, true, NanoFlagsOptions.ROOT_PUBLIC_KEYS);
        }
        VerifyOptions o = cfg.verify;
        boolean require = o.require != null ? o.require : official;
        // endorsementRoots (even empty) wins; else the embedded roots count for the official edge only.
        List<RootKey> roots = o.endorsementRoots != null ? o.endorsementRoots : official ? NanoFlagsOptions.ROOT_PUBLIC_KEYS : new ArrayList<>();
        if (!o.publicKeys.isEmpty()) {
            for (Jwk k : o.publicKeys) {
                if (k == null || !k.isPublicEd25519()) {
                    errors.add(new NanoFlagsException(ErrorCode.CONFIG,
                        "VerifyOptions.publicKeys must contain public Ed25519 JWKs only; other entries (including private keys) were ignored."));
                    break;
                }
            }
            return new Verifier(c, Signatures.importKeys(o.publicKeys), require, o.fetchKeys, roots);
        }
        if (o.fetchKeys || !official) return new Verifier(c, new ArrayList<>(), require, true, roots);
        return new Verifier(c, Signatures.importKeys(NanoFlagsOptions.OFFICIAL_SIGNING_KEYS), require, true, roots);
    }

    /** Pinned or embedded keys, plus the fetched ones that are usable now (not endorsement-checked, or endorsed and not revoked). */
    private List<Signatures.Key> all() {
        List<Signatures.Key> out = new ArrayList<>(base);
        if (!endorsing) {
            out.addAll(fetched);
            return out;
        }
        long now = clock.getAsLong() / 1000;
        Endorse.RevocationState rev = revocation;
        for (Endorse.EndorsedKey k : fetchedEndorsed) {
            if (rev != null && rev.kids.contains(k.kid)) continue;
            for (Endorse.Window w : k.windows) {
                if (Endorse.inWindow(w, now)) {
                    out.add(k.key);
                    break;
                }
            }
        }
        return out;
    }

    private List<Signatures.Key> rootKeys() {
        List<Signatures.Key> r = rootKeys;
        if (r == null) rootKeys = r = Endorse.importRoots(roots);
        return r;
    }

    /** The statement to persist with the bundle, or null. */
    JsonValue persistedRevocation() {
        Endorse.RevocationState r = revocation;
        return r == null ? null : r.doc;
    }

    /**
     * Takes a revocation statement into account when a root signed it and it is not older than the one already held.
     * {@code save}: write the store again when the held statement changed (not while restoring from it).
     */
    void noteRevocation(JsonValue doc, boolean save) {
        if (!endorsing || doc == JsonValue.UNDEFINED || doc == JsonValue.NULL) return;
        try {
            Endorse.Revocation r = Endorse.verifyRevocation(doc, rootKeys());
            Endorse.RevocationState held = revocation;
            if (r == null || (held != null && r.sequence < held.sequence)) return; // unsigned, malformed, or a replay of an older list
            Endorse.RevocationState next = Endorse.applyRevocation(held, r, Endorse.revocationDoc(r));
            revocation = next;
            if (save && next != held) c.persistCurrent();
        } catch (RuntimeException ignored) {
            // an unusable statement is ignored
        }
    }

    /** Learns newer revocations without making this verification wait for the network; a failure is retried after a minute. */
    private void maybeRevalidate() {
        long now = clock.getAsLong();
        if (revalidating || now - fetchedAtMillis <= KEYS_REVALIDATE_MILLIS || now - revalidateAtMillis <= KEYS_REFETCH_MILLIS) return;
        revalidateAtMillis = now;
        revalidating = true;
        Thread t = new Thread(() -> {
            try {
                synchronized (lock) {
                    reload();
                }
            } catch (InterruptedException | RuntimeException ignored) {
                // the next verification retries after a minute
            } finally {
                revalidating = false;
            }
        }, "nanoflags-keys");
        t.setDaemon(true);
        t.start();
    }

    /** Loads /v1/keys (caller holds {@code lock}). */
    private void reload() throws InterruptedException {
        Fetched f = fetch();
        fetched = f.plain;
        fetchedEndorsed = f.endorsed;
        fetchedAt = System.nanoTime();
        fetchedAtMillis = clock.getAsLong();
        everFetched = true;
    }

    private static final class Fetched {
        final List<Signatures.Key> plain;
        final List<Endorse.EndorsedKey> endorsed;

        Fetched(List<Signatures.Key> plain, List<Endorse.EndorsedKey> endorsed) {
            this.plain = plain;
            this.endorsed = endorsed;
        }
    }

    /**
     * The keys to verify a signature by {@code kid} with: the pinned or embedded keys plus those fetched from
     * {@code /v1/keys}. With refetch, a key id that none of them has (a rotation) loads {@code /v1/keys} once, again at
     * most once a minute.
     */
    List<Signatures.Key> keysFor(String kid) throws InterruptedException {
        if (!refetch) return base;
        synchronized (lock) {
            List<Signatures.Key> known = all();
            if (endorsing && !fetchedEndorsed.isEmpty()) maybeRevalidate();
            if (!known.isEmpty()) {
                if (kid == null) return known;
                for (Signatures.Key k : known) if (kid.equals(k.kid)) return known;
            }
            if (everFetched && System.nanoTime() - fetchedAt < KEYS_REFETCH_INTERVAL_NANOS) return known;
            try {
                reload();
                return all();
            } catch (NanoFlagsException e) {
                // Without any key the bundle cannot be checked. With the embedded keys the failed reload counts as this
                // minute's reload, so a bad key id cannot make every poll ask for keys.
                if (base.isEmpty()) throw e;
                fetchedAt = System.nanoTime();
                everFetched = true;
                return known;
            }
        }
    }

    private Fetched fetch() throws InterruptedException {
        // Public endpoint: the SDK key is deliberately not sent.
        HttpRequest req = HttpRequest.newBuilder(URI.create(c.cfg.baseUrl + "/v1/keys")).timeout(c.cfg.requestTimeout)
            .header("User-Agent", NanoFlagsClient.USER_AGENT).GET().build();
        try {
            HttpResponse<InputStream> res = c.http.send(req, HttpResponse.BodyHandlers.ofInputStream());
            byte[] body;
            try (InputStream in = res.body()) {
                if (res.statusCode() != 200) throw new NanoFlagsException(ErrorCode.HTTP, "signing keys request failed with HTTP " + res.statusCode(), res.statusCode(), null);
                body = in.readNBytes(1 << 20);
            }
            JsonValue doc = JsonValue.parse(body);
            if (endorsing) {
                // Nothing in "keys" is trusted on its own: only (kid, public key) pairs a root has endorsed, and only until revoked.
                noteRevocation(doc.field("revocation"), true);
                JsonValue es = doc.field("endorsements");
                List<JsonValue> docs = es instanceof JsonValue.Arr ? ((JsonValue.Arr) es).items() : new ArrayList<>();
                List<Endorse.EndorsedKey> trusted = Endorse.endorsedKeys(docs, rootKeys());
                if (trusted.isEmpty()) throw new NanoFlagsException(ErrorCode.SIGNATURE, "the edge returned no endorsed signing keys");
                return new Fetched(new ArrayList<>(), trusted);
            }
            JsonValue keys = doc.field("keys");
            List<Jwk> jwks = new ArrayList<>();
            if (keys instanceof JsonValue.Arr) for (JsonValue k : ((JsonValue.Arr) keys).items()) jwks.add(Jwk.fromJson(k));
            List<Signatures.Key> out = Signatures.importKeys(jwks);
            if (out.isEmpty()) throw new NanoFlagsException(ErrorCode.SIGNATURE, "the edge returned no usable signing keys");
            return new Fetched(out, new ArrayList<>());
        } catch (IOException e) {
            throw new NanoFlagsException(ErrorCode.NETWORK, e.toString(), 0, e);
        } catch (InvalidJsonException e) {
            throw new NanoFlagsException(ErrorCode.SIGNATURE, "invalid signing keys response: " + e.getMessage());
        }
    }
}

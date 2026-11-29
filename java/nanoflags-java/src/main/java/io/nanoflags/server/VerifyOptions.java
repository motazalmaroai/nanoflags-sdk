package io.nanoflags.server;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/** Bundle signature verification settings (see {@link NanoFlagsOptions.Builder#verify(VerifyOptions)}). */
public final class VerifyOptions {
    final List<Jwk> publicKeys;
    final boolean fetchKeys;
    final Boolean require;
    final List<RootKey> endorsementRoots;

    private VerifyOptions(Builder b) {
        this.publicKeys = Collections.unmodifiableList(new ArrayList<>(b.publicKeys));
        this.fetchKeys = b.fetchKeys;
        this.require = b.require;
        this.endorsementRoots = b.endorsementRoots == null ? null : Collections.unmodifiableList(new ArrayList<>(b.endorsementRoots));
    }

    public static Builder builder() { return new Builder(); }

    /** The configured endorsement roots, or {@code null} when none were set (see {@link Builder#endorsementRoots(List)}). */
    public List<RootKey> endorsementRoots() { return endorsementRoots; }

    public List<Jwk> publicKeys() { return publicKeys; }

    public boolean fetchKeys() { return fetchKeys; }

    /** {@code null}: required on the official edge, optional elsewhere. */
    public Boolean require() { return require; }

    public static final class Builder {
        private final List<Jwk> publicKeys = new ArrayList<>();
        private boolean fetchKeys;
        private Boolean require;
        private List<RootKey> endorsementRoots;

        private Builder() {}

        /**
         * Keys to verify with. None: {@link NanoFlagsOptions#OFFICIAL_SIGNING_KEYS} on the official edge, otherwise the
         * keys of {@code GET /v1/keys} on the configured edge. Pinning keys is stronger than fetching them: fetched keys
         * are only as trustworthy as the connection they arrived over.
         */
        public Builder publicKeys(List<Jwk> keys) {
            publicKeys.clear();
            publicKeys.addAll(keys);
            return this;
        }

        public Builder publicKey(Jwk key) {
            publicKeys.add(key);
            return this;
        }

        /** Also load keys from {@code GET /v1/keys} (once, then at most once a minute when a bundle names an unknown key id). */
        public Builder fetchKeys(boolean fetch) {
            this.fetchKeys = fetch;
            return this;
        }

        /** Refuse bundles that carry no signature. Default: true on the official edge, false elsewhere. */
        public Builder require(boolean require) {
            this.require = require;
            return this;
        }

        /**
         * Root public keys (Ed25519) that must endorse any signing key the SDK learns from {@code GET /v1/keys}
         * ({@code docs/design/key-endorsement.md}). Not set: the roots embedded in the SDK
         * ({@link NanoFlagsOptions#ROOT_PUBLIC_KEYS}) on the official edge, none elsewhere. With at least one root a
         * fetched key is trusted only if an endorsement for exactly that (kid, public key) verifies against a root and is
         * currently valid, and the kid is not revoked by a verified revocation; keys in {@link #publicKeys(List)} and the
         * embedded production keys need no endorsement. An empty list (also the default while the SDK embeds no roots)
         * keeps the earlier behaviour: fetched keys are trusted. Use it for a self-hosted edge whose keys you endorse with
         * your own roots; never derive it from anything the edge sends.
         */
        public Builder endorsementRoots(List<RootKey> roots) {
            this.endorsementRoots = new ArrayList<>(roots);
            return this;
        }

        public VerifyOptions build() { return new VerifyOptions(this); }
    }
}

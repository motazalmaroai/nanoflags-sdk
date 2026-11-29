package io.nanoflags.server;

import java.util.Objects;

/**
 * An Ed25519 root public key that vouches for bundle-signing keys (key endorsement, SDK bug 4). Same shape as the
 * {@code { id, x }} entries of the JS SDK. Only the public key is handled here; never pass a private key.
 */
public final class RootKey {
    private final String id;
    private final String x;

    /**
     * @param id conventionally {@code primary} or {@code backup}
     * @param x raw Ed25519 public key, base64url without padding (the {@code x} member of the public JWK, 43 characters)
     */
    public RootKey(String id, String x) {
        this.id = Objects.requireNonNull(id, "id");
        this.x = Objects.requireNonNull(x, "x");
    }

    public String id() { return id; }

    public String x() { return x; }

    @Override public boolean equals(Object o) { return o instanceof RootKey && ((RootKey) o).id.equals(id) && ((RootKey) o).x.equals(x); }

    @Override public int hashCode() { return Objects.hash(id, x); }

    @Override public String toString() { return "RootKey{id=" + id + ", x=" + x + "}"; }
}

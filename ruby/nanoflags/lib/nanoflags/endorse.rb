# frozen_string_literal: true

module NanoFlags
  # Key endorsements and revocations (SDK bug 4). Port of packages/sdk/src/endorse.ts; specification:
  # docs/design/key-endorsement.md of the NanoFlags monorepo.
  #
  # An offline ROOT key signs a statement "kid K is public key P, for bundle signing, valid A..B" (endorsement) or "these kids
  # are revoked" (revocation, with a sequence number). The SDK trusts a key it learned from +GET /v1/keys+ only through such a
  # statement. Only PUBLIC keys are handled here.
  #
  #   endorsement message = "nanoflags-key-endorsement-v1\n<kid>\n<publicKey>\n<purpose>\n<notBefore>\n<notAfter | ->"
  #   revocation message  = "nanoflags-key-revocation-v1\n<sequence>\n<issuedAt>\n<count>\n<kid> <revokedAt>\n..." (no trailing newline)
  #
  # @api private
  module Endorsement
    module_function

    ENDORSEMENT_CONTEXT = "nanoflags-key-endorsement-v1"
    REVOCATION_CONTEXT = "nanoflags-key-revocation-v1"
    # Clock skew allowed at both ends of a validity window, in seconds.
    CLOCK_SKEW_SECONDS = 300
    BUNDLE_SIGNING = "bundle-signing"
    MAX_ENDORSEMENTS = 64
    MAX_REVOKED = 1024
    MAX_SAFE_INTEGER = (2**53) - 1

    # \A ... \z on purpose: Ruby's $ also matches before a trailing newline.
    KID = /\A[A-Za-z0-9._-]{1,64}\z/
    B64_KEY = /\A[A-Za-z0-9_-]{43}\z/
    B64_SIG = /\A[A-Za-z0-9_-]{86}\z/

    Endorsed = Struct.new(:kid, :public_key, :purpose, :not_before, :not_after, :root_id, :signature)
    Revoked = Struct.new(:sequence, :issued_at, :revoked, :root_id, :signature) # revoked: [[kid, revokedAt], ...]
    Window = Struct.new(:not_before, :not_after)
    # A key trusted through endorsements (same +kid+ / +key+ members as Signature::Key): usable at +now+ when a window holds it.
    EndorsedKey = Struct.new(:kid, :key, :public_key, :windows)
    # What the SDK knows about revocations: the highest verified sequence, the revoked kids, and the statement to persist.
    State = Struct.new(:sequence, :kids, :doc)

    # A JSON number that is an integer in 0 ... 2^53-1 (like JS Number.isSafeInteger: 5.0 counts), else nil.
    def uint(value)
      n = case value
          when Integer then value
          when Float then value.finite? && value == value.floor ? value.to_i : nil
          end
      n && n >= 0 && n <= MAX_SAFE_INTEGER ? n : nil
    end

    # [ok, rootId]: absent or null is fine (nil); a string must look like a kid; anything else is invalid.
    def parse_root_id(doc)
      v = doc["rootId"]
      return [true, nil] if v.nil?

      v.is_a?(String) && v.match?(KID) ? [true, v] : [false, nil]
    end

    # Strict form check of an endorsement document; nil when it is not a valid v1 endorsement. The signature is NOT checked.
    def parse_endorsement(doc)
      return nil unless doc.is_a?(Hash) && uint(doc["v"]) == 1 && doc["type"] == "key-endorsement"

      kid, public_key, signature = doc["kid"], doc["publicKey"], doc["signature"]
      ok, root_id = parse_root_id(doc)
      return nil unless kid.is_a?(String) && kid.match?(KID)
      return nil unless public_key.is_a?(String) && public_key.match?(B64_KEY)
      return nil unless doc["purpose"] == BUNDLE_SIGNING

      not_before = uint(doc["notBefore"])
      return nil if not_before.nil?

      not_after = nil
      unless doc["notAfter"].nil?
        not_after = uint(doc["notAfter"])
        return nil if not_after.nil? || not_after < not_before
      end
      return nil unless signature.is_a?(String) && signature.match?(B64_SIG)
      return nil unless ok

      Endorsed.new(kid, public_key, BUNDLE_SIGNING, not_before, not_after, root_id, signature)
    end

    # Strict form check of a revocation document (entries sorted by kid, unique); the signature is NOT checked.
    def parse_revocation(doc)
      return nil unless doc.is_a?(Hash) && uint(doc["v"]) == 1 && doc["type"] == "key-revocation"

      sequence = uint(doc["sequence"])
      issued_at = uint(doc["issuedAt"])
      revoked = doc["revoked"]
      signature = doc["signature"]
      ok, root_id = parse_root_id(doc)
      return nil if sequence.nil? || sequence < 1 || issued_at.nil?
      return nil unless revoked.is_a?(Array) && revoked.length <= MAX_REVOKED
      return nil unless signature.is_a?(String) && signature.match?(B64_SIG) && ok

      out = []
      revoked.each do |e|
        return nil unless e.is_a?(Hash) && e["kid"].is_a?(String) && e["kid"].match?(KID)

        at = uint(e["revokedAt"])
        return nil if at.nil?
        return nil if !out.empty? && !(out.last[0].b < e["kid"].b) # sorted ascending (bytes), no duplicates

        out << [e["kid"], at]
      end
      Revoked.new(sequence, issued_at, out, root_id, signature)
    end

    def endorsement_message(e)
      [ENDORSEMENT_CONTEXT, e.kid, e.public_key, e.purpose, e.not_before.to_s, e.not_after.nil? ? "-" : e.not_after.to_s].join("\n")
    end

    def revocation_message(r)
      [REVOCATION_CONTEXT, r.sequence.to_s, r.issued_at.to_s, r.revoked.length.to_s, *r.revoked.map { |kid, at| "#{kid} #{at}" }].join("\n")
    end

    # Imports the embedded / configured root public keys. Malformed entries are skipped (an unusable root can never verify).
    def import_roots(roots)
      jwks = Array(roots).filter_map do |r|
        r = r.transform_keys(&:to_s) if r.is_a?(Hash)
        next unless r.is_a?(Hash) && r["id"].is_a?(String) && r["x"].is_a?(String) && r["x"].match?(B64_KEY)

        { "kty" => "OKP", "crv" => "Ed25519", "x" => r["x"], "kid" => r["id"] }
      end
      Signature.import_keys(jwks)
    end

    # True when one of +roots+ (the hinted root first) verifies +signature+ over +message+. Never raises.
    def signed_by_root?(roots, root_id, signature, message)
      sig = Signature.base64url_decode(signature)
      return false unless sig && sig.bytesize == 64

      data = message.b
      ordered = root_id.nil? ? roots : roots.select { |r| r.kid == root_id } + roots.reject { |r| r.kid == root_id }
      ordered.any? do |r|
        r.key.verify(nil, sig, data)
      rescue StandardError
        false
      end
    rescue StandardError
      false
    end

    # The endorsement when it is well-formed and signed by one of +roots+; the validity window is checked separately.
    def verify_endorsement(doc, roots)
      e = parse_endorsement(doc)
      return nil if e.nil? || roots.empty?

      signed_by_root?(roots, e.root_id, e.signature, endorsement_message(e)) ? e : nil
    end

    # The revocation when it is well-formed and signed by one of +roots+.
    def verify_revocation(doc, roots)
      r = parse_revocation(doc)
      return nil if r.nil? || roots.empty?

      signed_by_root?(roots, r.root_id, r.signature, revocation_message(r)) ? r : nil
    end

    # True when +now+ (unix seconds) is inside the window, allowing CLOCK_SKEW_SECONDS at both ends.
    def in_window?(w, now)
      now >= w.not_before - CLOCK_SKEW_SECONDS && (w.not_after.nil? || now <= w.not_after + CLOCK_SKEW_SECONDS)
    end

    # The keys that verified endorsements vouch for. A kid named with two different public keys is conflicted and dropped
    # (fail closed). Windows are kept so that validity is evaluated again at every use.
    def endorsed_keys(docs, roots)
      by_kid = {} # kid => [public_key, [windows]] or :conflict
      Array(docs).first(MAX_ENDORSEMENTS).each do |doc|
        e = verify_endorsement(doc, roots)
        next unless e

        have = by_kid[e.kid]
        window = Window.new(e.not_before, e.not_after)
        if have == :conflict
          next
        elsif have.nil?
          by_kid[e.kid] = [e.public_key, [window]]
        elsif have[0] != e.public_key
          by_kid[e.kid] = :conflict
        else
          have[1] << window
        end
      end
      by_kid.filter_map do |kid, v|
        next if v == :conflict

        imported = Signature.import_keys([{ "kty" => "OKP", "crv" => "Ed25519", "x" => v[0], "kid" => kid }])
        next unless imported.length == 1 # otherwise: not a usable Ed25519 key

        EndorsedKey.new(kid, imported[0].key, v[0], v[1])
      end
    end

    # The state after seeing +r+, or +held+ unchanged when +r+ is older than what was already seen (replay of a shorter
    # list). An equal or higher sequence is taken; the kids of earlier statements stay revoked within the session.
    def apply_revocation(held, r, doc)
      return held if held && r.sequence < held.sequence

      kids = (held ? held.kids : []).dup
      r.revoked.each { |kid, _| kids << kid }
      State.new(r.sequence, kids.uniq.freeze, doc)
    end

    # The statement as it is persisted: only the members that are signed, plus the root hint.
    def revocation_doc(r)
      d = { "v" => 1, "type" => "key-revocation", "sequence" => r.sequence, "issuedAt" => r.issued_at,
            "revoked" => r.revoked.map { |kid, at| { "kid" => kid, "revokedAt" => at } } }
      d["rootId"] = r.root_id if r.root_id && !r.root_id.empty?
      d["signature"] = r.signature
      d
    end
  end
end

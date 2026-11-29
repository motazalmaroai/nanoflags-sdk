# frozen_string_literal: true

require_relative "test_helper"
require "json"
require "digest"

# Key endorsement: the cross-language test vectors and the form / state rules (docs/design/key-endorsement.md).
#
# test/vectors/key-endorsement-v1.json is a verbatim copy of packages/sdk/test/vectors/key-endorsement-v1.json of the NanoFlags
# monorepo, produced by packages/sdk/scripts/gen-endorsement-vectors.mjs (test keys only, no authority anywhere). Do not edit
# it by hand: regenerate it there and copy it. Every SDK runs the same cases and must reach the same outcomes.
class TestEndorse < Minitest::Test
  E = NanoFlags::Endorsement
  VECTORS_PATH = File.join(__dir__, "vectors", "key-endorsement-v1.json")
  # sha256 of the monorepo's committed vector file; a change here means the vectors were regenerated (copy them again).
  VECTORS_SHA256 = "9b58d8eddb17afedcdec98b4eeee7f74bd5a892cb169e33f8b9d103aa3c8107e"
  V = JSON.parse(File.read(VECTORS_PATH))

  def roots(ids) = E.import_roots(ids.map { |i| { "id" => i, "x" => V["roots"][i] } })
  def kase(kind, name) = V[kind].find { |c| c["name"] == name }

  def test_embedded_roots_are_the_real_primary_and_backup_roots
    assert_equal [
      { "id" => "primary", "x" => "2jtTNnUyjrrS52Q5vpwuGsehWMJivIm9cG0qjKlXDCU" },
      { "id" => "backup", "x" => "3bsw7jg15wNm8tSxayC0vpqPlDkB3fc6lpKp4JUsjTo" }
    ], NanoFlags::ROOT_PUBLIC_KEYS
    assert_equal true, NanoFlags::ROOT_KEYS_EMBEDDED
  end

  def test_vector_file_is_the_copy_of_the_monorepo_file
    assert_equal VECTORS_SHA256, Digest::SHA256.file(VECTORS_PATH).hexdigest
    assert_equal "nanoflags-key-endorsement-v1", V["spec"]
    assert_equal [22, 10, 12], [V["endorsements"].length, V["revocations"].length, V["scenarios"].length]
  end

  def test_every_endorsement_case
    rs = roots(%w[primary backup])
    assert_equal E::CLOCK_SKEW_SECONDS, V["clockSkewSeconds"]
    V["endorsements"].each do |c|
      parsed = E.parse_endorsement(c["doc"])
      assert_equal c["expect"]["form"], !parsed.nil?, "#{c['name']}: form"
      assert_equal c["message"], E.endorsement_message(parsed), "#{c['name']}: message" if c["expect"]["rootVerified"]
      verified = E.verify_endorsement(c["doc"], rs)
      assert_equal c["expect"]["rootVerified"], !verified.nil?, "#{c['name']}: rootVerified"
      assert_equal c["expect"]["current"], E.in_window?(E::Window.new(verified.not_before, verified.not_after), V["now"]), "#{c['name']}: current" if verified
    end
  end

  def test_every_revocation_case
    rs = roots(%w[primary backup])
    V["revocations"].each do |c|
      parsed = E.parse_revocation(c["doc"])
      assert_equal c["expect"]["form"], !parsed.nil?, "#{c['name']}: form"
      assert_equal c["message"], E.revocation_message(parsed), "#{c['name']}: message" if c["expect"]["rootVerified"]
      assert_equal c["expect"]["rootVerified"], !E.verify_revocation(c["doc"], rs).nil?, "#{c['name']}: rootVerified"
    end
  end

  def test_every_scenario
    V["scenarios"].each do |sc|
      rs = roots(sc["roots"])
      keys = E.endorsed_keys(sc["endorsements"].map { |n| kase("endorsements", n)["doc"] }, rs)
      state = nil
      sc["revocations"].each do |n|
        r = E.verify_revocation(kase("revocations", n)["doc"], rs)
        state = E.apply_revocation(state, r, E.revocation_doc(r)) if r
      end
      trusted = keys.select { |k| !(state && state.kids.include?(k.kid)) && k.windows.any? { |w| E.in_window?(w, sc["now"]) } }
                    .to_h { |k| [k.kid, k.public_key] }
      assert_equal sc["expectTrusted"], trusted, sc["name"]
    end
  end

  GOOD = V["endorsements"].find { |c| c["name"] == "valid-primary" }["doc"]

  def test_form_checks_for_endorsements
    refute_nil E.parse_endorsement(GOOD)
    refute_nil E.parse_endorsement(GOOD.merge("extra" => 1)) # unknown members are ignored
    [["kid", 5], ["publicKey", nil], ["purpose", nil], ["notBefore", "1"], ["notBefore", 1.5], ["notBefore", -1], ["notBefore", true],
     ["notAfter", "x"], ["signature", "short"], ["rootId", 7], ["v", true], ["v", 2], ["kid", "k2\n"], ["kid", ""]].each do |k, v|
      assert_nil E.parse_endorsement(GOOD.merge(k => v)), "#{k}=#{v.inspect}"
    end
    assert_nil E.parse_endorsement(GOOD.reject { |k, _| k == "purpose" })
    refute_nil E.parse_endorsement(GOOD.merge("rootId" => nil))
    assert_nil E.parse_endorsement(GOOD.merge("notBefore" => 2**53))
    refute_nil E.parse_endorsement(GOOD.merge("notBefore" => 1_790_000_000.0, "notAfter" => nil)) # JS: 5.0 is the integer 5
    [nil, [GOOD], "{}", 7].each { |junk| assert_nil E.parse_endorsement(junk) }
  end

  def test_form_checks_for_revocations
    rev = V["revocations"].find { |c| c["name"] == "revokes-k1-k2-seq3" }["doc"]
    refute_nil E.parse_revocation(rev)
    assert_nil E.parse_revocation(rev.merge("revoked" => rev["revoked"].reverse))
    assert_nil E.parse_revocation(rev.merge("revoked" => "k1"))
    assert_nil E.parse_revocation(rev.merge("revoked" => Array.new(1025) { { "kid" => "k", "revokedAt" => 1 } }))
    assert_nil E.parse_revocation(rev.merge("sequence" => 0))
    assert_nil E.parse_revocation(rev.merge("rootId" => 5))
  end

  def test_the_endorsement_cap_is_64_documents
    rs = roots(%w[primary])
    assert_equal [], E.endorsed_keys([nil] * 64 + [GOOD], rs) # the valid one is the 65th and is not looked at
    assert_equal 1, E.endorsed_keys([GOOD], rs).length
  end

  def test_malformed_roots_are_skipped_and_no_roots_verify_nothing
    x = V["roots"]["primary"]
    assert_equal [], E.import_roots([{ "id" => "primary", "x" => "short" }, { "id" => 1, "x" => x }, nil, "x", { "x" => x }])
    assert_nil E.verify_endorsement(GOOD, [])
  end

  def test_revocation_state
    mk = ->(seq, kids) { E::Revoked.new(seq, 1, kids.map { |k| [k, 1] }, nil, "") }
    s1 = E.apply_revocation(nil, mk.(5, %w[a b]), "d5")
    assert_same s1, E.apply_revocation(s1, mk.(2, %w[a]), "d2") # an older sequence changes nothing
    equal = E.apply_revocation(s1, mk.(5, %w[c]), "d5b")
    assert_equal [5, %w[a b c]], [equal.sequence, equal.kids.sort]
    newer = E.apply_revocation(equal, mk.(7, []), "d7") # kids are never un-revoked within a session
    assert_equal [7, %w[a b c], "d7"], [newer.sequence, newer.kids.sort, newer.doc]
  end
end

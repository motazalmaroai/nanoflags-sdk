# frozen_string_literal: true

require_relative "test_helper"
require_relative "fake_edge"

# Client behaviour with endorsement checking on (docs/design/key-endorsement.md; port of packages/sdk/test/endorsement.test.ts).
# Roots are passed as verify: { endorsement_roots: [...] }; the SDK embeds none yet. Every key here is a throwaway.
class TestEndorsement < Minitest::Test
  Root = Struct.new(:id, :key) do
    def x = [key.public_to_der[-32..]].pack("m0").tr("+/", "-_").delete("=")
    def sign(message) = [key.sign(nil, message)].pack("m0").tr("+/", "-_").delete("=")
  end

  def new_root(id) = Root.new(id, OpenSSL::PKey.generate_key("ED25519"))


  def setup
    @edge = FakeEdge.new
    @errors = Queue.new
    @seen = []
    @clients = []
    @primary = new_root("primary")
    @backup = new_root("backup")
    @stranger = new_root("stranger")
    @attacker = OpenSSL::PKey.generate_key("ED25519")
    @roots = [@primary, @backup].map { |r| { "id" => r.id, "x" => r.x } }
  end

  def teardown
    @clients.each(&:close)
  end

  def now_s = Time.now.to_i

  def memory(text) = NanoFlags::Store::Memory.new.tap { |m| m.text = text }

  def endorsement(root, kid: @edge.kid, public_key: @edge.jwk["x"], not_before: now_s - 3600, not_after: now_s + 86_400, purpose: "bundle-signing")
    msg = ["nanoflags-key-endorsement-v1", kid, public_key, purpose, not_before.to_s, not_after.nil? ? "-" : not_after.to_s].join("\n")
    { "v" => 1, "type" => "key-endorsement", "kid" => kid, "publicKey" => public_key, "purpose" => purpose, "notBefore" => not_before,
      "notAfter" => not_after, "rootId" => root.id, "signature" => root.sign(msg) }
  end

  def revocation(root, sequence, kids)
    revoked = kids.sort.map { |k| { "kid" => k, "revokedAt" => now_s - 10 } }
    issued = now_s
    msg = ["nanoflags-key-revocation-v1", sequence.to_s, issued.to_s, revoked.length.to_s, *revoked.map { |r| "#{r['kid']} #{r['revokedAt']}" }].join("\n")
    { "v" => 1, "type" => "key-revocation", "sequence" => sequence, "issuedAt" => issued, "revoked" => revoked, "rootId" => root.id, "signature" => root.sign(msg) }
  end

  def listed = [@edge.jwk.merge("alg" => "EdDSA", "use" => "sig", "status" => "active")]

  def client(keys_body, public_keys: nil, roots: @roots, **opts)
    @edge.keys_body = keys_body
    verify = { endorsement_roots: roots, require: true }
    verify[:public_keys] = public_keys if public_keys
    c = NanoFlags::Client.new("nf_srv_test", base_url: FakeEdge::BASE, service: "ruby-tests", http: @edge, verify: verify, events: false,
                                             streaming: false, poll_interval: 3600, on_error: ->(e) { @errors << e }, **opts)
    @clients << c
    c
  end

  def codes
    @seen << @errors.pop until @errors.empty?
    @seen.map(&:code)
  end

  def assert_rejected(keys_body, **opts)
    @edge.set_bundle(FakeEdge.bundle(3))
    yield if block_given?
    c = client(keys_body, **opts)
    refute c.wait_until_ready(5) # the first load finished without a usable bundle
    assert_nil c.revision
    assert_equal "not-ready", c.status
    assert_equal :signature, codes.first
    c
  end

  def test_a_valid_endorsement_makes_the_unknown_kid_trusted
    @edge.set_bundle(FakeEdge.bundle(3))
    c = client({ "keys" => listed, "endorsements" => [endorsement(@primary)] })
    assert c.wait_until_ready(5)
    assert_equal [3, "ready", []], [c.revision, c.status, codes]
  end

  def test_the_backup_root_is_accepted_too
    @edge.set_bundle(FakeEdge.bundle(3))
    assert client({ "keys" => listed, "endorsements" => [endorsement(@backup)] }).wait_until_ready(5)
  end

  def test_no_endorsements_at_all_a_plain_keys_answer
    assert_rejected({ "keys" => listed })
    assert_equal 1, @edge.count("/v1/keys")
  end

  def test_an_old_edge_answer_without_the_new_members
    assert_rejected({ "keys" => listed, "unknown" => 1 })
  end

  def test_an_endorsement_by_a_root_the_sdk_does_not_trust
    assert_rejected({ "keys" => listed, "endorsements" => [endorsement(@stranger)] })
  end

  def test_an_endorsement_for_another_kid
    assert_rejected({ "keys" => listed, "endorsements" => [endorsement(@primary, kid: "k9")] })
  end

  def test_an_endorsement_for_another_public_key_under_the_same_kid
    other = @edge.jwk.merge("x" => Root.new("a", @attacker).x)
    assert_rejected({ "keys" => [other], "endorsements" => [endorsement(@primary)] }) { @edge.sign_with!(@attacker) }
  end

  def test_an_expired_endorsement
    assert_rejected({ "keys" => listed, "endorsements" => [endorsement(@primary, not_before: now_s - 7200, not_after: now_s - 1000)] })
  end

  def test_a_not_yet_valid_endorsement
    assert_rejected({ "keys" => listed, "endorsements" => [endorsement(@primary, not_before: now_s + 1000)] })
  end

  def test_a_tampered_signature
    e = endorsement(@primary)
    e["signature"] = (e["signature"][0] == "A" ? "B" : "A") + e["signature"][1..]
    assert_rejected({ "keys" => listed, "endorsements" => [e] })
  end

  def test_another_purpose_or_a_wrong_form
    assert_rejected({ "keys" => listed, "endorsements" => [endorsement(@primary, purpose: "root-signing"), { "v" => 1 }, nil, "x"] })
  end

  def test_a_revocation_signature_does_not_endorse
    e = endorsement(@primary)
    e["signature"] = revocation(@primary, 1, [])["signature"]
    assert_rejected({ "keys" => listed, "endorsements" => [e] })
  end

  def test_a_rejected_update_keeps_the_last_good_bundle_makes_the_client_stale_and_the_floor_holds
    @edge.set_bundle(FakeEdge.bundle(3))
    c = client({ "keys" => listed, "endorsements" => [endorsement(@primary)] })
    assert c.wait_until_ready(5)
    assert_equal 3, c.revision
    @edge.set_bundle(FakeEdge.bundle(9))
    @edge.sign_with!(@attacker) # the attacker's key signs r9 under the endorsed kid
    c.refresh
    assert_equal [3, "stale", :signature], [c.revision, c.status, codes.last]
    @edge.set_bundle(FakeEdge.bundle(4))
    c.refresh
    assert_equal 4, c.revision
    @edge.set_bundle(FakeEdge.bundle(2))
    c.refresh
    assert_equal [4, :rollback], [c.revision, codes.last]
  end

  def test_a_pinned_key_needs_no_endorsement_and_keys_is_not_consulted
    @edge.set_bundle(FakeEdge.bundle(3))
    c = client({ "keys" => listed }, public_keys: [@edge.jwk])
    assert c.wait_until_ready(5)
    assert_equal [3, 0], [c.revision, @edge.count("/v1/keys")]
  end

  def test_the_attackers_key_listed_under_a_pinned_kid_is_not_trusted
    @edge.set_bundle(FakeEdge.bundle(3))
    @edge.sign_with!(@attacker)
    c = client({ "keys" => [@edge.jwk.merge("x" => Root.new("a", @attacker).x)] }, public_keys: [@edge.jwk])
    refute c.wait_until_ready(5)
    assert_equal [nil, :signature, 0], [c.revision, codes.first, @edge.count("/v1/keys")]
  end

  def test_with_an_empty_roots_list_nothing_changes
    @edge.set_bundle(FakeEdge.bundle(3))
    c = client({ "keys" => listed }, roots: [])
    assert c.wait_until_ready(5)
    assert_equal [3, []], [c.revision, codes]
  end

  def test_without_the_option_another_edge_is_not_subject_to_the_check
    @edge.set_bundle(FakeEdge.bundle(3))
    @edge.keys_body = { "keys" => listed }
    c = NanoFlags::Client.new("nf_srv_test", base_url: FakeEdge::BASE, http: @edge, verify: { fetch_keys: true }, events: false, streaming: false, poll_interval: 3600)
    @clients << c
    assert c.wait_until_ready(5)
    assert_equal 3, c.revision
  end

  def test_the_official_edge_is_checked_with_the_embedded_roots_unless_the_option_gives_an_empty_list
    mk = ->(verify) { NanoFlags::Client.new("nf_srv_test", base_url: NanoFlags::OFFICIAL_EDGE_URL, http: @edge, verify: verify, events: false, start: false) }
    assert_equal true, mk.(nil).instance_variable_get(:@endorsing)
    assert_equal true, mk.({ endorsement_roots: @roots }).instance_variable_get(:@endorsing)
    assert_equal false, mk.({ endorsement_roots: [] }).instance_variable_get(:@endorsing)
  end

  # ---------------------------------------------------------------------------------------------------- revocation

  def test_a_revoked_kid_is_not_trusted_even_with_a_valid_endorsement
    assert_rejected({ "keys" => listed, "endorsements" => [endorsement(@primary)], "revocation" => revocation(@primary, 2, [@edge.kid]) })
  end

  def test_a_forged_revocation_is_ignored
    @edge.set_bundle(FakeEdge.bundle(3))
    c = client({ "keys" => listed, "endorsements" => [endorsement(@primary)], "revocation" => revocation(@stranger, 2, [@edge.kid]) })
    assert c.wait_until_ready(5)
    assert_equal 3, c.revision
  end

  def test_a_later_revocation_stops_a_trusted_key_and_an_older_list_does_not_undo_it
    e = endorsement(@primary)
    @edge.set_bundle(FakeEdge.bundle(3))
    c = client({ "keys" => listed, "endorsements" => [e] })
    assert c.wait_until_ready(5)
    assert_equal 3, c.revision
    # Two hours later the edge serves a revocation (sequence 5); the next verification refreshes the keys in the background.
    offset = 2 * 3600.0
    c.define_singleton_method(:monotonic) { super() + offset }
    @edge.keys_body = { "keys" => listed, "endorsements" => [e], "revocation" => revocation(@primary, 5, [@edge.kid]) }
    @edge.set_bundle(FakeEdge.bundle(4))
    c.refresh
    assert wait_for { @edge.count("/v1/keys") >= 2 && c.instance_variable_get(:@revocation) }
    assert_equal 5, c.instance_variable_get(:@revocation).sequence
    @edge.set_bundle(FakeEdge.bundle(5)) # the kid is revoked now: refused
    c.refresh
    after = c.revision
    assert after < 5
    assert_equal :signature, codes.last
    # Replaying the older, shorter list (sequence 1, nothing revoked) changes nothing.
    offset = 4 * 3600.0
    @edge.keys_body = { "keys" => listed, "endorsements" => [e], "revocation" => revocation(@primary, 1, []) }
    @edge.set_bundle(FakeEdge.bundle(6))
    c.refresh
    sleep 0.3
    c.refresh
    assert_equal [after, :signature, 5], [c.revision, codes.last, c.instance_variable_get(:@revocation).sequence]
  end

  # ---------------------------------------------------------------------------------------------------- persistence

  def test_the_revocation_is_stored_with_the_bundle_verified_again_on_restore_and_a_tampered_copy_cannot_lower_it
    e = endorsement(@primary)
    @edge.set_bundle(FakeEdge.bundle(3))
    store = NanoFlags::Store::Memory.new
    c = client({ "keys" => listed, "endorsements" => [e], "revocation" => revocation(@primary, 7, ["old"]) }, store: store)
    assert c.wait_until_ready(5)
    assert wait_for { (s = store.get) && JSON.parse(s).key?("revocation") }
    saved = JSON.parse(store.get)
    assert_equal [7, "old"], [saved["revocation"]["sequence"], saved["revocation"]["revoked"][0]["kid"]]
    c.close

    # A restart: the stored statement (verified again against the roots) revokes the edge's kid at sequence 9; the edge answers
    # with an older revocation and the endorsement, and the key stays refused (the stored copy is not restored either).
    k_rev = revocation(@primary, 9, [@edge.kid])
    @edge.set_bundle(FakeEdge.bundle(4))
    c2 = client({ "keys" => listed, "endorsements" => [e], "revocation" => revocation(@primary, 7, []) },
                store: memory(JSON.generate(saved.merge("revocation" => k_rev))))
    refute c2.wait_until_ready(5)
    c2.refresh
    assert_includes codes, :signature
    assert_nil c2.revision

    before = codes.length
    # The same record with a tampered statement (sequence edited, the signature no longer fits) is ignored.
    c3 = client({ "keys" => listed, "endorsements" => [e] }, store: memory(JSON.generate(saved.merge("revocation" => k_rev.merge("sequence" => 1)))))
    assert c3.wait_until_ready(5)
    c3.refresh
    assert_equal [4, []], [c3.revision, codes.drop(before)]
  end

  def test_without_a_store_the_revocation_is_kept_in_memory_only
    @edge.set_bundle(FakeEdge.bundle(3))
    c = client({ "keys" => listed, "endorsements" => [endorsement(@primary)], "revocation" => revocation(@primary, 2, ["other"]) })
    assert c.wait_until_ready(5)
    assert_equal [3, 2], [c.revision, c.instance_variable_get(:@revocation).sequence]
  end
end

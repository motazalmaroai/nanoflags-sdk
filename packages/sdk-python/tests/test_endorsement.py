"""Client behaviour with endorsement checking on (docs/design/key-endorsement.md; port of packages/sdk/test/endorsement.test.ts).

Roots are passed as ``VerifyOptions(endorsement_roots=...)``; the SDK embeds none yet. Every key here is a throwaway.
"""

from __future__ import annotations

import base64
import json
import time
from typing import Any, Dict, List, Optional

import pytest
from conftest import FakeEdge, b64url, make_bundle, wait_for
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

import nanoflags.client as client_module
from nanoflags import OFFICIAL_EDGE_URL, NanoFlags, NanoFlagsError, VerifyOptions


class Root:
    def __init__(self, rid: str) -> None:
        self.id = rid
        self.key = Ed25519PrivateKey.generate()
        self.x = b64url(self.key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw))

    def sign(self, message: str) -> str:
        return b64url(self.key.sign(message.encode()))


PRIMARY, BACKUP, STRANGER = Root("primary"), Root("backup"), Root("stranger")
ROOTS = [{"id": r.id, "x": r.x} for r in (PRIMARY, BACKUP)]
ATTACKER = Ed25519PrivateKey.generate()


def now_s() -> int:
    return int(time.time())


def endorsement(root: Root, edge: FakeEdge, *, kid: Optional[str] = None, public_key: Optional[str] = None, not_before: Optional[int] = None, not_after: Any = "default", purpose: str = "bundle-signing") -> Dict[str, Any]:
    f = {
        "kid": kid or edge.kid,
        "publicKey": public_key or edge.jwk["x"],
        "purpose": purpose,
        "notBefore": now_s() - 3600 if not_before is None else not_before,
        "notAfter": now_s() + 86400 if not_after == "default" else not_after,
    }
    message = "\n".join(["nanoflags-key-endorsement-v1", f["kid"], f["publicKey"], f["purpose"], str(f["notBefore"]), "-" if f["notAfter"] is None else str(f["notAfter"])])
    return {"v": 1, "type": "key-endorsement", **f, "rootId": root.id, "signature": root.sign(message)}


def revocation(root: Root, sequence: int, kids: List[str]) -> Dict[str, Any]:
    revoked = [{"kid": k, "revokedAt": now_s() - 10} for k in sorted(kids)]
    issued = now_s()
    message = "\n".join(["nanoflags-key-revocation-v1", str(sequence), str(issued), str(len(revoked)), *[f"{r['kid']} {r['revokedAt']}" for r in revoked]])
    return {"v": 1, "type": "key-revocation", "sequence": sequence, "issuedAt": issued, "revoked": revoked, "rootId": root.id, "signature": root.sign(message)}


def listed(edge: FakeEdge) -> List[Dict[str, Any]]:
    return [{**edge.jwk, "alg": "EdDSA", "use": "sig", "status": "active"}]


def make(edge: FakeEdge, keys_body: Optional[Dict[str, Any]], *, start: bool = True, public_keys: Any = "fetch", roots: Any = ROOTS, **kw: Any) -> NanoFlags:
    edge.keys_body = keys_body
    opts: Dict[str, Any] = dict(base_url=edge.base_url, live_url=edge.live_url, verify=VerifyOptions(public_keys=public_keys, endorsement_roots=roots), events=False, poll_interval=30, streaming=False, start=start)
    opts.update(kw)
    c = NanoFlags("nf_srv_test", **opts)
    c._test_errors = []  # type: ignore[attr-defined]
    c.on("error", c._test_errors.append)  # type: ignore[attr-defined]
    return c


def codes(c: NanoFlags) -> List[str]:
    return [e.code for e in c._test_errors]  # type: ignore[attr-defined]


@pytest.fixture
def clients():
    made: List[NanoFlags] = []
    yield made
    for c in made:
        c.close()


def test_a_valid_endorsement_makes_the_unknown_kid_trusted(edge: FakeEdge, clients: list) -> None:
    edge.set_bundle(make_bundle(3))
    c = make(edge, {"keys": listed(edge), "endorsements": [endorsement(PRIMARY, edge)]})
    clients.append(c)
    assert c.wait_until_ready(5) and c.revision == 3 and c.status == "ready" and codes(c) == []


def test_the_backup_root_is_accepted_too(edge: FakeEdge, clients: list) -> None:
    edge.set_bundle(make_bundle(3))
    c = make(edge, {"keys": listed(edge), "endorsements": [endorsement(BACKUP, edge)]})
    clients.append(c)
    assert c.wait_until_ready(5) and c.revision == 3


def _rejected(edge: FakeEdge, clients: list, body: Dict[str, Any], attacker: bool = False, **kw: Any) -> NanoFlags:
    edge.set_bundle(make_bundle(3))
    if attacker:
        edge.signature = edge.sign(edge.text, edge.revision, edge.checksum, ATTACKER)
    c = make(edge, body, **kw)
    clients.append(c)
    assert not c.wait_until_ready(5)  # the first load finished without a usable bundle
    assert c.revision is None and c.status == "not-ready"
    assert codes(c)[0] == "signature"
    assert edge.count("/v1/keys") == 1
    return c


def test_no_endorsements_at_all_a_plain_keys_answer(edge: FakeEdge, clients: list) -> None:
    _rejected(edge, clients, {"keys": listed(edge)})


def test_an_old_edge_answer_without_the_new_members(edge: FakeEdge, clients: list) -> None:
    _rejected(edge, clients, {"keys": listed(edge), "unknown": 1})


def test_an_endorsement_by_a_root_the_sdk_does_not_trust(edge: FakeEdge, clients: list) -> None:
    _rejected(edge, clients, {"keys": listed(edge), "endorsements": [endorsement(STRANGER, edge)]})


def test_an_endorsement_for_another_kid(edge: FakeEdge, clients: list) -> None:
    _rejected(edge, clients, {"keys": listed(edge), "endorsements": [endorsement(PRIMARY, edge, kid="k9")]})


def test_an_endorsement_for_another_public_key_under_the_same_kid(edge: FakeEdge, clients: list) -> None:
    # The attacker's key is listed under the kid the owner's key has; the bundle is signed by the attacker's key.
    attacker_x = b64url(ATTACKER.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw))
    other = {**edge.jwk, "x": attacker_x}
    _rejected(edge, clients, {"keys": [other], "endorsements": [endorsement(PRIMARY, edge)]}, attacker=True)


def test_an_expired_endorsement(edge: FakeEdge, clients: list) -> None:
    _rejected(edge, clients, {"keys": listed(edge), "endorsements": [endorsement(PRIMARY, edge, not_before=now_s() - 7200, not_after=now_s() - 1000)]})


def test_a_not_yet_valid_endorsement(edge: FakeEdge, clients: list) -> None:
    _rejected(edge, clients, {"keys": listed(edge), "endorsements": [endorsement(PRIMARY, edge, not_before=now_s() + 1000)]})


def test_a_tampered_signature(edge: FakeEdge, clients: list) -> None:
    e = endorsement(PRIMARY, edge)
    e["signature"] = ("B" if e["signature"][0] == "A" else "A") + e["signature"][1:]
    _rejected(edge, clients, {"keys": listed(edge), "endorsements": [e]})


def test_another_purpose_or_a_wrong_form(edge: FakeEdge, clients: list) -> None:
    _rejected(edge, clients, {"keys": listed(edge), "endorsements": [endorsement(PRIMARY, edge, purpose="root-signing"), {"v": 1}, None, "x"]})


def test_a_revocation_signature_does_not_endorse(edge: FakeEdge, clients: list) -> None:
    e = endorsement(PRIMARY, edge)
    e["signature"] = revocation(PRIMARY, 1, [])["signature"]
    _rejected(edge, clients, {"keys": listed(edge), "endorsements": [e]})


def test_a_rejected_update_keeps_the_last_good_bundle_makes_the_client_stale_and_the_floor_holds(edge: FakeEdge, clients: list) -> None:
    edge.set_bundle(make_bundle(3))
    c = make(edge, {"keys": listed(edge), "endorsements": [endorsement(PRIMARY, edge)]})
    clients.append(c)
    assert c.wait_until_ready(5) and c.revision == 3
    # The attacker's key signs r9 under the endorsed kid.
    edge.set_bundle(make_bundle(9))
    edge.signature = edge.sign(edge.text, edge.revision, edge.checksum, ATTACKER)
    c.refresh()
    assert c.revision == 3 and c.status == "stale" and codes(c)[-1] == "signature"
    # The honest key still works afterwards, and an older revision is refused (rollback floor).
    edge.set_bundle(make_bundle(4))
    c.refresh()
    assert c.revision == 4
    edge.set_bundle(make_bundle(2))
    c.refresh()
    assert c.revision == 4 and codes(c)[-1] == "rollback"


def test_a_pinned_key_needs_no_endorsement_and_keys_is_not_consulted(edge: FakeEdge, clients: list) -> None:
    edge.set_bundle(make_bundle(3))
    c = make(edge, {"keys": listed(edge)}, public_keys=[edge.jwk])
    clients.append(c)
    assert c.wait_until_ready(5) and c.revision == 3 and edge.count("/v1/keys") == 0


def test_the_attackers_key_listed_under_a_pinned_kid_is_not_trusted(edge: FakeEdge, clients: list) -> None:
    attacker_x = b64url(ATTACKER.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw))
    edge.set_bundle(make_bundle(3))
    edge.signature = edge.sign(edge.text, edge.revision, edge.checksum, ATTACKER)
    c = make(edge, {"keys": [{**edge.jwk, "x": attacker_x}]}, public_keys=[edge.jwk])
    clients.append(c)
    assert not c.wait_until_ready(5) and c.revision is None and codes(c)[0] == "signature" and edge.count("/v1/keys") == 0


def test_with_an_empty_roots_list_nothing_changes(edge: FakeEdge, clients: list) -> None:
    edge.set_bundle(make_bundle(3))
    c = make(edge, {"keys": listed(edge)}, roots=[])
    clients.append(c)
    assert c.wait_until_ready(5) and c.revision == 3 and codes(c) == []


def test_without_the_option_another_edge_is_not_subject_to_the_check(edge: FakeEdge, clients: list) -> None:
    edge.set_bundle(make_bundle(3))
    edge.keys_body = {"keys": listed(edge)}
    c = NanoFlags("nf_srv_test", base_url=edge.base_url, live_url=edge.live_url, verify=VerifyOptions(public_keys="fetch"), events=False, streaming=False, poll_interval=30)
    clients.append(c)
    assert c.wait_until_ready(5) and c.revision == 3 and not c._endorsing


def test_the_official_edge_is_endorsement_checked_by_default_with_the_embedded_roots_and_the_option_overrides() -> None:
    plain = NanoFlags("nf_srv_test", base_url=OFFICIAL_EDGE_URL, start=False, events=False)
    assert plain._endorsing is True and len(plain._endorsement_roots) == 2
    opt = NanoFlags("nf_srv_test", base_url=OFFICIAL_EDGE_URL, start=False, events=False, verify=VerifyOptions(endorsement_roots=ROOTS))
    assert opt._endorsing is True
    empty = NanoFlags("nf_srv_test", base_url=OFFICIAL_EDGE_URL, start=False, events=False, verify=VerifyOptions(endorsement_roots=[]))
    assert empty._endorsing is False
    # The roots option on another edge turns the check on too.
    other = NanoFlags("nf_srv_test", base_url="https://flags.example.test", start=False, events=False, verify=VerifyOptions(public_keys="fetch", endorsement_roots=ROOTS))
    assert other._endorsing is True


# ---------------------------------------------------------------------------------------------------------- revocation


def test_a_revoked_kid_is_not_trusted_even_with_a_valid_endorsement(edge: FakeEdge, clients: list) -> None:
    _rejected(edge, clients, {"keys": listed(edge), "endorsements": [endorsement(PRIMARY, edge)], "revocation": revocation(PRIMARY, 2, [edge.kid])})


def test_a_forged_revocation_is_ignored(edge: FakeEdge, clients: list) -> None:
    edge.set_bundle(make_bundle(3))
    c = make(edge, {"keys": listed(edge), "endorsements": [endorsement(PRIMARY, edge)], "revocation": revocation(STRANGER, 2, [edge.kid])})
    clients.append(c)
    assert c.wait_until_ready(5) and c.revision == 3


def test_a_later_revocation_stops_a_trusted_key_and_an_older_list_does_not_undo_it(edge: FakeEdge, clients: list, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(client_module, "_KEYS_REVALIDATE", 0.0)
    monkeypatch.setattr(client_module, "_KEYS_REFETCH", 0.0)
    e = endorsement(PRIMARY, edge)
    edge.set_bundle(make_bundle(3))
    c = make(edge, {"keys": listed(edge), "endorsements": [e]})
    clients.append(c)
    assert c.wait_until_ready(5) and c.revision == 3
    # The edge now serves a revocation (sequence 5); the next verification refreshes the keys in the background.
    edge.keys_body = {"keys": listed(edge), "endorsements": [e], "revocation": revocation(PRIMARY, 5, [edge.kid])}
    edge.set_bundle(make_bundle(4))
    c.refresh()
    assert wait_for(lambda: edge.count("/v1/keys") >= 2 and c._revocation is not None)
    assert c._revocation.sequence == 5  # type: ignore[union-attr]
    # Now the kid is revoked: the next bundle is refused.
    edge.set_bundle(make_bundle(5))
    c.refresh()
    assert c.revision < 5 and codes(c)[-1] == "signature"
    after = c.revision
    # Replaying the older, shorter list (sequence 1, nothing revoked) changes nothing.
    edge.keys_body = {"keys": listed(edge), "endorsements": [e], "revocation": revocation(PRIMARY, 1, [])}
    edge.set_bundle(make_bundle(6))
    c.refresh()
    time.sleep(0.3)
    c.refresh()
    assert c.revision == after and codes(c)[-1] == "signature"
    assert c._revocation.sequence == 5  # type: ignore[union-attr]


# ---------------------------------------------------------------------------------------------------------- persistence


class MemoryStore:
    def __init__(self, value: Optional[str] = None) -> None:
        self.value = value

    def get(self) -> Optional[str]:
        return self.value

    def set(self, value: str) -> None:
        self.value = value


def test_the_revocation_is_stored_with_the_bundle_verified_again_on_restore_and_a_tampered_copy_cannot_lower_it(edge: FakeEdge, clients: list) -> None:
    e = endorsement(PRIMARY, edge)
    edge.set_bundle(make_bundle(3))
    store = MemoryStore()
    c = make(edge, {"keys": listed(edge), "endorsements": [e], "revocation": revocation(PRIMARY, 7, ["old"])}, store=store)
    clients.append(c)
    assert c.wait_until_ready(5) and c.revision == 3
    assert wait_for(lambda: store.value is not None and "revocation" in json.loads(store.value))
    saved = json.loads(store.value)  # type: ignore[arg-type]
    assert saved["revocation"]["sequence"] == 7 and saved["revocation"]["revoked"][0]["kid"] == "old"
    c.close()

    # A restart: the stored statement (verified again against the roots) revokes the edge's kid at sequence 9; the edge answers
    # with an older revocation and the endorsement, and the key stays refused (the stored copy is not restored either).
    k_rev = revocation(PRIMARY, 9, [edge.kid])
    persisted = {**saved, "revocation": k_rev}
    edge.set_bundle(make_bundle(4))
    c2 = make(edge, {"keys": listed(edge), "endorsements": [e], "revocation": revocation(PRIMARY, 7, [])}, store=MemoryStore(json.dumps(persisted)))
    clients.append(c2)
    assert not c2.wait_until_ready(5)
    c2.refresh()
    assert "signature" in codes(c2) and c2.revision is None

    # The same record with a tampered statement (sequence edited, the signature no longer fits) is ignored.
    forged = {**k_rev, "sequence": 1}
    c3 = make(edge, {"keys": listed(edge), "endorsements": [e]}, store=MemoryStore(json.dumps({**saved, "revocation": forged})))
    clients.append(c3)
    assert c3.wait_until_ready(5)
    c3.refresh()
    assert codes(c3) == [] and c3.revision == 4


def test_without_a_store_the_revocation_is_kept_in_memory_only(edge: FakeEdge, clients: list) -> None:
    edge.set_bundle(make_bundle(3))
    c = make(edge, {"keys": listed(edge), "endorsements": [endorsement(PRIMARY, edge)], "revocation": revocation(PRIMARY, 2, ["other"])})
    clients.append(c)
    assert c.wait_until_ready(5) and c.revision == 3
    assert c._revocation is not None and c._revocation.sequence == 2

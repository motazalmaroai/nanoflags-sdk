"""Key endorsement: the cross-language test vectors and the form / state rules (docs/design/key-endorsement.md).

``tests/vectors/key-endorsement-v1.json`` is a verbatim copy of ``packages/sdk/test/vectors/key-endorsement-v1.json`` of the
monorepo, produced by ``packages/sdk/scripts/gen-endorsement-vectors.mjs`` (test keys only, no authority anywhere). Do not edit
it by hand: regenerate it there and copy it. Every SDK runs the same cases and must reach the same outcomes.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any, Dict, List

import pytest

import nanoflags
from nanoflags.endorse import (
    CLOCK_SKEW_SECONDS,
    RevocationState,
    Window,
    apply_revocation,
    endorsed_keys,
    endorsement_message,
    import_roots,
    in_window,
    parse_endorsement,
    parse_revocation,
    revocation_doc,
    revocation_message,
    verify_endorsement,
    verify_revocation,
)
from nanoflags.roots import ROOT_KEYS_EMBEDDED, ROOT_PUBLIC_KEYS

VECTORS_PATH = Path(__file__).parent / "vectors" / "key-endorsement-v1.json"
#: sha256 of the JS repository's committed vector file; a change here means the vectors were regenerated (copy them again).
VECTORS_SHA256 = "9b58d8eddb17afedcdec98b4eeee7f74bd5a892cb169e33f8b9d103aa3c8107e"
V: Dict[str, Any] = json.loads(VECTORS_PATH.read_text(encoding="utf-8"))


def root_list(ids: List[str]) -> List[Dict[str, str]]:
    return [{"id": i, "x": V["roots"][i]} for i in ids]


def case(kind: str, name: str) -> Dict[str, Any]:
    return next(c for c in V[kind] if c["name"] == name)


def test_embedded_roots_are_the_real_primary_and_backup_public_keys() -> None:
    assert ROOT_PUBLIC_KEYS == (
        {"id": "primary", "x": "2jtTNnUyjrrS52Q5vpwuGsehWMJivIm9cG0qjKlXDCU"},
        {"id": "backup", "x": "3bsw7jg15wNm8tSxayC0vpqPlDkB3fc6lpKp4JUsjTo"},
    )
    assert ROOT_KEYS_EMBEDDED is True
    assert nanoflags.ROOT_PUBLIC_KEYS is ROOT_PUBLIC_KEYS and nanoflags.ROOT_KEYS_EMBEDDED is True


def test_vector_file_is_the_copy_of_the_js_repository_file() -> None:
    assert hashlib.sha256(VECTORS_PATH.read_bytes()).hexdigest() == VECTORS_SHA256
    assert V["spec"] == "nanoflags-key-endorsement-v1"
    assert (len(V["endorsements"]), len(V["revocations"]), len(V["scenarios"])) == (22, 10, 12)


def test_every_endorsement_case() -> None:
    roots = import_roots(root_list(["primary", "backup"]))
    assert V["clockSkewSeconds"] == CLOCK_SKEW_SECONDS
    for c in V["endorsements"]:
        parsed = parse_endorsement(c["doc"])
        assert (parsed is not None) == c["expect"]["form"], f"{c['name']}: form"
        if c["expect"]["rootVerified"]:
            assert endorsement_message(parsed) == c["message"], f"{c['name']}: message"  # type: ignore[arg-type]
        verified = verify_endorsement(c["doc"], roots)
        assert (verified is not None) == c["expect"]["rootVerified"], f"{c['name']}: rootVerified"
        if verified is not None:
            assert in_window(Window(verified.not_before, verified.not_after), V["now"]) == c["expect"]["current"], f"{c['name']}: current"


def test_every_revocation_case() -> None:
    roots = import_roots(root_list(["primary", "backup"]))
    for c in V["revocations"]:
        parsed = parse_revocation(c["doc"])
        assert (parsed is not None) == c["expect"]["form"], f"{c['name']}: form"
        if c["expect"]["rootVerified"]:
            assert revocation_message(parsed) == c["message"], f"{c['name']}: message"  # type: ignore[arg-type]
        assert (verify_revocation(c["doc"], roots) is not None) == c["expect"]["rootVerified"], f"{c['name']}: rootVerified"


@pytest.mark.parametrize("sc", V["scenarios"], ids=[s["name"] for s in V["scenarios"]])
def test_every_scenario(sc: Dict[str, Any]) -> None:
    roots = import_roots(root_list(sc["roots"]))
    docs = [case("endorsements", n)["doc"] for n in sc["endorsements"]]
    keys = endorsed_keys(docs, roots)
    state = None
    for n in sc["revocations"]:
        r = verify_revocation(case("revocations", n)["doc"], roots)
        if r is not None:
            state = apply_revocation(state, r, revocation_doc(r))
    trusted = {k.kid: k.public_key for k in keys if not (state and k.kid in state.kids) and any(in_window(w, sc["now"]) for w in k.windows)}
    assert trusted == sc["expectTrusted"], sc["name"]


GOOD = case("endorsements", "valid-primary")["doc"]


def test_form_checks_for_endorsements() -> None:
    assert parse_endorsement(GOOD) is not None
    assert parse_endorsement({**GOOD, "extra": 1}) is not None  # unknown members are ignored
    for k, v in [("kid", 5), ("publicKey", None), ("purpose", None), ("notBefore", "1"), ("notBefore", 1.5), ("notBefore", -1), ("notBefore", True),
                 ("notAfter", "x"), ("signature", "short"), ("rootId", 7), ("v", True), ("v", 2), ("kid", "k2\n"), ("kid", "")]:
        assert parse_endorsement({**GOOD, k: v}) is None, f"{k}={v!r}"
    d = dict(GOOD)
    del d["purpose"]
    assert parse_endorsement(d) is None
    assert parse_endorsement({**GOOD, "rootId": None}) is not None
    assert parse_endorsement({**GOOD, "notBefore": 2**53}) is None
    assert parse_endorsement({**GOOD, "notBefore": 1790000000.0, "notAfter": None}) is not None  # JS: 5.0 is the integer 5
    for junk in (None, [GOOD], "{}", 7):
        assert parse_endorsement(junk) is None


def test_form_checks_for_revocations() -> None:
    rev = case("revocations", "revokes-k1-k2-seq3")["doc"]
    assert parse_revocation(rev) is not None
    assert parse_revocation({**rev, "revoked": list(reversed(rev["revoked"]))}) is None
    assert parse_revocation({**rev, "revoked": "k1"}) is None
    assert parse_revocation({**rev, "revoked": [{"kid": "k", "revokedAt": 1}] * 1025}) is None
    assert parse_revocation({**rev, "sequence": 0}) is None
    assert parse_revocation({**rev, "rootId": 5}) is None


def test_the_endorsement_cap_is_64_documents() -> None:
    roots = import_roots(root_list(["primary"]))
    junk: List[Any] = [None] * 64
    assert endorsed_keys(junk + [GOOD], roots) == []  # the valid one is the 65th and is not looked at
    assert len(endorsed_keys([GOOD], roots)) == 1


def test_malformed_roots_are_skipped_and_no_roots_verify_nothing() -> None:
    assert import_roots([{"id": "primary", "x": "short"}, {"id": 1, "x": V["roots"]["primary"]}, None, "x", {"x": V["roots"]["primary"]}]) == []
    assert verify_endorsement(GOOD, []) is None


def test_revocation_state() -> None:
    from nanoflags.endorse import Revocation

    def mk(seq: int, kids: List[str]) -> Revocation:
        return Revocation(seq, 1, tuple((k, 1) for k in kids), None, "")

    s1 = apply_revocation(None, mk(5, ["a", "b"]), "d5")
    assert apply_revocation(s1, mk(2, ["a"]), "d2") is s1  # an older sequence changes nothing
    equal = apply_revocation(s1, mk(5, ["c"]), "d5b")
    assert equal.sequence == 5 and sorted(equal.kids) == ["a", "b", "c"]
    newer = apply_revocation(equal, mk(7, []), "d7")  # kids are never un-revoked within a session
    assert newer.sequence == 7 and sorted(newer.kids) == ["a", "b", "c"] and newer.doc == "d7"
    assert isinstance(newer, RevocationState)

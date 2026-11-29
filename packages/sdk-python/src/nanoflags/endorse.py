"""Key endorsements and revocations (SDK bug 4). Port of ``packages/sdk/src/endorse.ts``.

Specification: ``docs/design/key-endorsement.md``. An offline ROOT key signs a statement "kid K is public key P, for bundle
signing, valid A..B" (endorsement) or "these kids are revoked" (revocation, with a sequence number). The SDK trusts a key it
learned from ``GET /v1/keys`` only through such a statement. Only PUBLIC keys are handled here.

endorsement message = ``"nanoflags-key-endorsement-v1\\n<kid>\\n<publicKey>\\n<purpose>\\n<notBefore>\\n<notAfter | ->"``
revocation message  = ``"nanoflags-key-revocation-v1\\n<sequence>\\n<issuedAt>\\n<count>\\n<kid> <revokedAt>\\n..."`` (no trailing newline)
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Dict, FrozenSet, List, Mapping, Optional, Sequence, Tuple

from cryptography.exceptions import InvalidSignature

from .verify import ImportedKey, base64url_decode, import_public_keys

__all__ = [
    "BUNDLE_SIGNING",
    "CLOCK_SKEW_SECONDS",
    "ENDORSEMENT_CONTEXT",
    "MAX_ENDORSEMENTS",
    "MAX_REVOKED",
    "REVOCATION_CONTEXT",
    "EndorsedKey",
    "Endorsement",
    "Revocation",
    "RevocationState",
    "Window",
    "apply_revocation",
    "endorsed_keys",
    "endorsement_message",
    "import_roots",
    "in_window",
    "parse_endorsement",
    "parse_revocation",
    "revocation_doc",
    "revocation_message",
    "verify_endorsement",
    "verify_revocation",
]

ENDORSEMENT_CONTEXT = "nanoflags-key-endorsement-v1"
REVOCATION_CONTEXT = "nanoflags-key-revocation-v1"
#: Clock skew allowed at both ends of a validity window, in seconds.
CLOCK_SKEW_SECONDS = 300
BUNDLE_SIGNING = "bundle-signing"
MAX_ENDORSEMENTS = 64
MAX_REVOKED = 1024

_MAX_SAFE_INTEGER = 2**53 - 1
# ``fullmatch`` on purpose: Python's ``$`` also matches before a trailing newline.
_KID = re.compile(r"[A-Za-z0-9._-]{1,64}")
_B64_KEY = re.compile(r"[A-Za-z0-9_-]{43}")
_B64_SIG = re.compile(r"[A-Za-z0-9_-]{86}")


@dataclass(frozen=True)
class Endorsement:
    kid: str
    public_key: str
    purpose: str
    not_before: int
    not_after: Optional[int]
    root_id: Optional[str]
    signature: str


@dataclass(frozen=True)
class Revocation:
    sequence: int
    issued_at: int
    revoked: Tuple[Tuple[str, int], ...]  # (kid, revokedAt), sorted by kid, unique
    root_id: Optional[str]
    signature: str


@dataclass(frozen=True)
class Window:
    not_before: int
    not_after: Optional[int]


@dataclass(frozen=True)
class EndorsedKey(ImportedKey):
    """A key trusted through endorsements: usable at ``now`` when one of its windows contains it."""

    public_key: str = ""
    windows: Tuple[Window, ...] = ()


@dataclass(frozen=True)
class RevocationState:
    """What the SDK knows about revocations: the highest verified sequence, the revoked kids, and the statement to persist."""

    sequence: int
    kids: FrozenSet[str]
    doc: Any


def _str(v: Any) -> bool:
    return isinstance(v, str)


def _uint(v: Any) -> Optional[int]:
    """A JSON number that is an integer in 0 ... 2^53-1 (like JS ``Number.isSafeInteger``: ``5.0`` counts), else None."""
    if isinstance(v, bool):
        return None
    if isinstance(v, int):
        n = v
    elif isinstance(v, float) and v == v and v not in (float("inf"), float("-inf")) and v.is_integer():
        n = int(v)
    else:
        return None
    return n if 0 <= n <= _MAX_SAFE_INTEGER else None


def _parse_root_id(doc: Mapping[str, Any]) -> Tuple[bool, Optional[str]]:
    """(ok, rootId): absent or null is fine (None); a string must look like a kid; anything else is invalid."""
    v = doc.get("rootId")
    if v is None:
        return True, None
    if _str(v) and _KID.fullmatch(v):
        return True, v
    return False, None


def parse_endorsement(doc: Any) -> Optional[Endorsement]:
    """Strict form check of an endorsement document; None when it is not a valid v1 endorsement. The signature is NOT checked."""
    if not isinstance(doc, Mapping) or _uint(doc.get("v")) != 1 or doc.get("type") != "key-endorsement":
        return None
    kid, public_key, purpose, signature = doc.get("kid"), doc.get("publicKey"), doc.get("purpose"), doc.get("signature")
    ok, root_id = _parse_root_id(doc)
    if not _str(kid) or not _KID.fullmatch(kid):
        return None
    if not _str(public_key) or not _B64_KEY.fullmatch(public_key):
        return None
    if purpose != BUNDLE_SIGNING:
        return None
    not_before = _uint(doc.get("notBefore"))
    if not_before is None:
        return None
    raw_after = doc.get("notAfter")
    not_after: Optional[int] = None
    if raw_after is not None:
        not_after = _uint(raw_after)
        if not_after is None or not_after < not_before:
            return None
    if not _str(signature) or not _B64_SIG.fullmatch(signature):
        return None
    if not ok:
        return None
    return Endorsement(kid, public_key, BUNDLE_SIGNING, not_before, not_after, root_id, signature)


def parse_revocation(doc: Any) -> Optional[Revocation]:
    """Strict form check of a revocation document (entries sorted by kid, unique); the signature is NOT checked."""
    if not isinstance(doc, Mapping) or _uint(doc.get("v")) != 1 or doc.get("type") != "key-revocation":
        return None
    sequence, issued_at = _uint(doc.get("sequence")), _uint(doc.get("issuedAt"))
    revoked, signature = doc.get("revoked"), doc.get("signature")
    ok, root_id = _parse_root_id(doc)
    if sequence is None or sequence < 1 or issued_at is None:
        return None
    if not isinstance(revoked, list) or len(revoked) > MAX_REVOKED:
        return None
    if not _str(signature) or not _B64_SIG.fullmatch(signature) or not ok:
        return None
    out: List[Tuple[str, int]] = []
    for e in revoked:
        if not isinstance(e, Mapping):
            return None
        kid, at = e.get("kid"), _uint(e.get("revokedAt"))
        if not _str(kid) or not _KID.fullmatch(kid) or at is None:
            return None
        if out and not out[-1][0] < kid:  # sorted ascending, no duplicates
            return None
        out.append((kid, at))
    return Revocation(sequence, issued_at, tuple(out), root_id, signature)


def endorsement_message(e: Endorsement) -> str:
    return "\n".join([ENDORSEMENT_CONTEXT, e.kid, e.public_key, e.purpose, str(e.not_before), "-" if e.not_after is None else str(e.not_after)])


def revocation_message(r: Revocation) -> str:
    return "\n".join([REVOCATION_CONTEXT, str(r.sequence), str(r.issued_at), str(len(r.revoked)), *[f"{kid} {at}" for kid, at in r.revoked]])


def import_roots(roots: Sequence[Any]) -> List[ImportedKey]:
    """Imports the embedded / configured root public keys. Malformed entries are skipped (an unusable root can never verify)."""
    jwks = [
        {"kty": "OKP", "crv": "Ed25519", "x": r["x"], "kid": r["id"]}
        for r in roots
        if isinstance(r, Mapping) and _str(r.get("id")) and _str(r.get("x")) and _B64_KEY.fullmatch(r["x"])
    ]
    return import_public_keys(jwks)


def _signed_by_root(roots: Sequence[ImportedKey], root_id: Optional[str], signature: str, message: str) -> bool:
    """True when one of ``roots`` (the hinted root first) verifies ``signature`` over ``message``. Never raises."""
    try:
        sig = base64url_decode(signature)
    except Exception:  # noqa: BLE001
        return False
    if len(sig) != 64:
        return False
    data = message.encode("utf-8")
    ordered = list(roots) if root_id is None else [r for r in roots if r.kid == root_id] + [r for r in roots if r.kid != root_id]
    for r in ordered:
        try:
            r.key.verify(sig, data)
            return True
        except InvalidSignature:
            continue
        except Exception:  # noqa: BLE001 - try the next root
            continue
    return False


def verify_endorsement(doc: Any, roots: Sequence[ImportedKey]) -> Optional[Endorsement]:
    """The endorsement when it is well-formed and signed by one of ``roots``; the validity window is checked separately."""
    e = parse_endorsement(doc)
    if e is None or not roots:
        return None
    return e if _signed_by_root(roots, e.root_id, e.signature, endorsement_message(e)) else None


def verify_revocation(doc: Any, roots: Sequence[ImportedKey]) -> Optional[Revocation]:
    """The revocation when it is well-formed and signed by one of ``roots``."""
    r = parse_revocation(doc)
    if r is None or not roots:
        return None
    return r if _signed_by_root(roots, r.root_id, r.signature, revocation_message(r)) else None


def in_window(w: Window, now: float) -> bool:
    """True when ``now`` (unix seconds) is inside the window, allowing ``CLOCK_SKEW_SECONDS`` at both ends."""
    return now >= w.not_before - CLOCK_SKEW_SECONDS and (w.not_after is None or now <= w.not_after + CLOCK_SKEW_SECONDS)


def endorsed_keys(docs: Sequence[Any], roots: Sequence[ImportedKey]) -> List[EndorsedKey]:
    """The keys that verified endorsements vouch for.

    A kid named with two different public keys is conflicted and dropped (fail closed). Windows are kept so that validity is
    evaluated again at every use.
    """
    by_kid: Dict[str, Any] = {}  # kid -> [public_key, [windows]] or None (conflict)
    for doc in list(docs)[:MAX_ENDORSEMENTS]:
        e = verify_endorsement(doc, roots)
        if e is None:
            continue
        window = Window(e.not_before, e.not_after)
        if e.kid not in by_kid:
            by_kid[e.kid] = (e.public_key, [window])
        elif by_kid[e.kid] is None:
            continue
        elif by_kid[e.kid][0] != e.public_key:
            by_kid[e.kid] = None
        else:
            by_kid[e.kid][1].append(window)
    out: List[EndorsedKey] = []
    for kid, v in by_kid.items():
        if v is None:
            continue
        imported = import_public_keys([{"kty": "OKP", "crv": "Ed25519", "x": v[0], "kid": kid}])
        if len(imported) == 1:  # otherwise: not a usable Ed25519 key
            out.append(EndorsedKey(kid=kid, key=imported[0].key, public_key=v[0], windows=tuple(v[1])))
    return out


def apply_revocation(held: Optional[RevocationState], r: Revocation, doc: Any) -> RevocationState:
    """The state after seeing ``r``, or ``held`` unchanged when ``r`` is older than what was already seen (replay of a shorter list).

    An equal or higher sequence is taken; the kids of earlier statements stay revoked within the session (a kid is never un-revoked).
    """
    if held is not None and r.sequence < held.sequence:
        return held
    kids = set(held.kids if held is not None else ())
    kids.update(kid for kid, _ in r.revoked)
    return RevocationState(r.sequence, frozenset(kids), doc)


def revocation_doc(r: Revocation) -> Dict[str, Any]:
    """The statement as it is persisted: only the members that are signed, plus the root hint."""
    d: Dict[str, Any] = {"v": 1, "type": "key-revocation", "sequence": r.sequence, "issuedAt": r.issued_at, "revoked": [{"kid": k, "revokedAt": a} for k, a in r.revoked]}
    if r.root_id:
        d["rootId"] = r.root_id
    d["signature"] = r.signature
    return d

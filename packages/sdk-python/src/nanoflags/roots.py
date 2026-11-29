"""Embedded ROOT public keys (Ed25519) that vouch for bundle-signing keys.

Port of ``packages/sdk/src/roots.ts``. Design and cross-language specification: ``docs/design/key-endorsement.md``.

The real primary and backup roots are embedded (public keys only), so the endorsement check is ON by default for the
official edge: a key fetched from ``GET /v1/keys`` is trusted only with a valid, current endorsement. Rotating a root means
a new SDK release.

Entry shape: ``{"id": "primary", "x": "<43 characters, base64url>"}`` (``x`` = the raw public key, the ``x`` member of the
public JWK). Never put a private key here.
"""

from __future__ import annotations

from typing import Mapping, Tuple

__all__ = ["ROOT_KEYS_EMBEDDED", "ROOT_PUBLIC_KEYS"]

ROOT_PUBLIC_KEYS: Tuple[Mapping[str, str], ...] = (
    {"id": "primary", "x": "2jtTNnUyjrrS52Q5vpwuGsehWMJivIm9cG0qjKlXDCU"},
    {"id": "backup", "x": "3bsw7jg15wNm8tSxayC0vpqPlDkB3fc6lpKp4JUsjTo"},
)

#: True when at least one root is embedded, i.e. the endorsement check is on by default for the official edge.
ROOT_KEYS_EMBEDDED: bool = len(ROOT_PUBLIC_KEYS) > 0

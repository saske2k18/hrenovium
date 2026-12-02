"""Sign a HrenOvium release-manifest.json with an Ed25519 private key."""

import argparse
import hashlib
import json
import os
from pathlib import Path

B = 256
Q = 2**255 - 19
D = -121665 * pow(121666, Q - 2, Q) % Q
I = pow(2, (Q - 1) // 4, Q)


def _inv(x):
    return pow(x, Q - 2, Q)


def _xrecover(y):
    xx = (y * y - 1) * _inv(D * y * y + 1)
    x = pow(xx, (Q + 3) // 8, Q)
    if (x * x - xx) % Q != 0:
        x = (x * I) % Q
    if x % 2 != 0:
        x = Q - x
    return x


BY = 4 * _inv(5) % Q
BX = _xrecover(BY)
BASE = (BX, BY)


def _edwards(p, q):
    x1, y1 = p
    x2, y2 = q
    x3 = (x1 * y2 + x2 * y1) * _inv(1 + D * x1 * x2 * y1 * y2) % Q
    y3 = (y1 * y2 + x1 * x2) * _inv(1 - D * x1 * x2 * y1 * y2) % Q
    return (x3, y3)


def _scalarmult(p, e):
    if e == 0:
        return (0, 1)
    q = _scalarmult(p, e // 2)
    q = _edwards(q, q)
    if e & 1:
        q = _edwards(q, p)
    return q


def _encodeint(y):
    bits = [(y >> i) & 1 for i in range(B)]
    return bytes(sum(bits[i * 8 + j] << j for j in range(8)) for i in range(B // 8))


def _encodepoint(p):
    x, y = p
    bits = [(y >> i) & 1 for i in range(B - 1)] + [x & 1]
    return bytes(sum(bits[i * 8 + j] << j for j in range(8)) for i in range(B // 8))


def _h(m):
    return hashlib.sha512(m).digest()


def _bit(h, i):
    return (h[i // 8] >> (i % 8)) & 1


def _hint(m):
    h = _h(m)
    return sum(2**i * _bit(h, i) for i in range(2 * B))


L = 2**252 + 27742317777372353535851937790883648493


def ed25519_publickey(sk: bytes) -> bytes:
    h = _h(sk)
    a = 2 ** (B - 2) + sum(2**i * _bit(h, i) for i in range(3, B - 2))
    return _encodepoint(_scalarmult(BASE, a))


def ed25519_sign(message: bytes, sk: bytes, pk: bytes) -> bytes:
    h = _h(sk)
    a = 2 ** (B - 2) + sum(2**i * _bit(h, i) for i in range(3, B - 2))
    r = _hint(bytes(h[B // 8 : B // 4]) + message)
    rp = _scalarmult(BASE, r)
    s = (r + _hint(_encodepoint(rp) + pk + message) * a) % L
    return _encodepoint(rp) + _encodeint(s)


def canonical_payload(manifest: dict) -> bytes:
    inst = manifest.get("artifacts", {}).get("installer_exe", {})
    parts = [
        "hrenovium",
        str(manifest.get("tag", "")),
        str(manifest.get("build_revision", 0)),
        str(inst.get("file", "")),
        str(inst.get("sha256", "")).lower(),
        str(inst.get("url", "")),
    ]
    return "\n".join(parts).encode("utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--key", type=Path, default=None)
    args = parser.parse_args()

    key_path = args.key or (
        Path(os.environ["HRENOVIUM_SIGNING_KEY"])
        if "HRENOVIUM_SIGNING_KEY" in os.environ
        else Path.home() / ".hrenovium" / "release-ed25519.key"
    )
    sk = bytes.fromhex(key_path.read_text(encoding="utf-8").strip())
    if len(sk) != 32:
        raise SystemExit("Ed25519 private key must be 32 bytes (64 hex chars)")
    pk = ed25519_publickey(sk)

    data = json.loads(args.manifest.read_text(encoding="utf-8"))
    payload = canonical_payload(data)
    sig = ed25519_sign(payload, sk, pk)
    data["signature_ed25519"] = sig.hex()
    args.manifest.write_text(
        json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(f"Signed {args.manifest} (pubkey={pk.hex()})")


if __name__ == "__main__":
    main()

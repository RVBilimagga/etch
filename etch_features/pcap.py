"""Classic libpcap read/write with stdlib struct (linktype 1 = Ethernet)."""
from __future__ import annotations

import struct
from pathlib import Path

LINKTYPE_ETHERNET = 1
_MAGICS = {b"\xd4\xc3\xb2\xa1": "<", b"\xa1\xb2\xc3\xd4": ">",   # microsecond timestamps
           b"\x4d\x3c\xb2\xa1": "<", b"\xa1\xb2\x3c\x4d": ">"}   # nanosecond timestamps


def read_pcap(path) -> list[bytes]:
    """Return the raw frames of a classic pcap file (either byte order)."""
    data = Path(path).read_bytes()
    if len(data) < 24 or data[:4] not in _MAGICS:
        raise ValueError(f"{path}: not a classic pcap file (pcapng is not supported)")
    end = _MAGICS[data[:4]]
    linktype = struct.unpack(end + "I", data[20:24])[0]
    if linktype != LINKTYPE_ETHERNET:
        raise ValueError(f"{path}: linktype {linktype} unsupported, need 1 (Ethernet)")
    frames, off = [], 24
    while off + 16 <= len(data):
        incl_len = struct.unpack(end + "I", data[off + 8:off + 12])[0]
        off += 16
        frames.append(data[off:off + incl_len])
        off += incl_len
    return frames


def write_pcap(path, frames, interval_us: int = 100) -> None:
    """Write frames as little-endian microsecond pcap, one frame every `interval_us`."""
    out = [struct.pack("<IHHiIII", 0xA1B2C3D4, 2, 4, 0, 0, 65535, LINKTYPE_ETHERNET)]
    for i, f in enumerate(frames):
        t = i * interval_us
        out.append(struct.pack("<IIII", t // 1_000_000, t % 1_000_000, len(f), len(f)))
        out.append(bytes(f))
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_bytes(b"".join(out))

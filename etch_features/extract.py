"""Raw Ethernet frame -> 23 feature bits (layout: docs/CONTRACTS.md section 1)."""
from __future__ import annotations

import json
import struct
from pathlib import Path

import numpy as np

from .pcap import read_pcap

N_FEATURES = 23
BUCKETS = json.loads((Path(__file__).with_name("buckets.json")).read_text())
PROTO_CODE = {6: 0, 17: 1, 1: 2}


def port_code(port: int, ranges) -> int:
    """First matching [lo, hi, code] range wins."""
    for lo, hi, code in ranges:
        if lo <= port <= hi:
            return code
    return 0


def edge_code(v: int, edges) -> int:
    """Number of edges <= v (edges sorted ascending)."""
    return sum(v >= e for e in edges)


def parse(frame: bytes) -> dict | None:
    """Header fields of an IPv4 frame, or None if not IPv4."""
    off, etype = 14, struct.unpack("!H", frame[12:14])[0] if len(frame) >= 14 else 0
    if etype == 0x8100 and len(frame) >= 18:  # 802.1Q VLAN tag
        off, etype = 18, struct.unpack("!H", frame[16:18])[0]
    if etype != 0x0800 or len(frame) < off + 20 or frame[off] >> 4 != 4:
        return None
    ihl = frame[off] & 0xF
    total, ff, ttl, proto = struct.unpack("!HHBB", frame[off + 2:off + 4] + frame[off + 6:off + 10])
    f = dict(proto=proto, total=total, ttl=ttl, ihl=ihl, df=ff >> 14 & 1, mf=ff >> 13 & 1,
             flags=0, sport=0, dport=0, window=0)
    l4 = frame[off + max(ihl, 5) * 4:]
    if ff & 0x1FFF == 0:  # only the first fragment carries the L4 header
        if proto in (6, 17) and len(l4) >= 4:
            f["sport"], f["dport"] = struct.unpack("!HH", l4[:4])
        if proto == 6 and len(l4) >= 16:
            f["flags"], f["window"] = l4[13] & 0x3F, struct.unpack("!H", l4[14:16])[0]
    return f


def features_from_frame(frame: bytes) -> np.ndarray:
    x = np.zeros(N_FEATURES, np.uint8)
    f = parse(frame)
    if f is None:
        x[0:2] = 1  # protocol 'other' (code 3), everything else 0
        return x

    def put(start, width, code):
        for k in range(width):
            x[start + k] = code >> k & 1

    put(0, 2, PROTO_CODE.get(f["proto"], 3))
    put(2, 6, f["flags"])  # FIN SYN RST PSH ACK URG == TCP flag bits 0..5
    put(8, 3, port_code(f["dport"], BUCKETS["dst_port"]))
    put(11, 2, port_code(f["sport"], BUCKETS["src_port"]))
    put(13, 3, edge_code(f["total"], BUCKETS["length"]))
    put(16, 2, edge_code(f["ttl"], BUCKETS["ttl"]))
    put(18, 2, edge_code(f["window"], BUCKETS["window"]) if f["proto"] == 6 else 0)
    x[20], x[21], x[22] = f["ihl"] > 5, f["df"], f["mf"]
    return x


def extract_frames(frames) -> np.ndarray:
    return np.stack([features_from_frame(f) for f in frames]) if frames else np.zeros((0, N_FEATURES), np.uint8)


def extract_pcap(path) -> np.ndarray:
    """(N, 23) uint8 feature matrix for every frame in a pcap."""
    return extract_frames(read_pcap(path))

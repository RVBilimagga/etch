import struct

import numpy as np

from etch_features.dataset import load_dataset
from etch_features.extract import extract_pcap, features_from_frame
from etch_features.pcap import read_pcap, write_pcap
from etch_features.traffic import CLASSES, generate


def syn_frame() -> bytes:
    """Hand-built TCP SYN 51000 -> 443, TTL 64, DF, window 64240, IP total length 60."""
    ip = struct.pack("!BBHHHBBH4s4s", 0x45, 0, 60, 1, 0x4000, 64, 6, 0, bytes([10, 0, 0, 2]), bytes([1, 1, 1, 1]))
    tcp = struct.pack("!HHIIBBHHH", 51000, 443, 7, 0, 0xA0, 0x02, 64240, 0, 0) + bytes(20)
    return bytes(12) + b"\x08\x00" + ip + tcp


def test_syn_features():
    x = features_from_frame(syn_frame())
    # SYN(3), dst web=1(8), src ephemeral=3(11,12), len 60 -> 4(15), ttl 64 -> 1(16), win -> 3(18,19), DF(21)
    assert x.dtype == np.uint8 and x.shape == (23,)
    assert np.flatnonzero(x).tolist() == [3, 8, 11, 12, 15, 16, 18, 19, 21]


def test_non_ipv4_is_other():
    arp = bytes(12) + b"\x08\x06" + bytes(46)
    assert np.flatnonzero(features_from_frame(arp)).tolist() == [0, 1]
    assert np.flatnonzero(features_from_frame(b"\x00")).tolist() == [0, 1]  # truncated junk


def test_pcap_roundtrip(tmp_path):
    frames = generate("benign", 50, 0) + generate("malformed", 50, 0)
    write_pcap(tmp_path / "a.pcap", frames)
    assert read_pcap(tmp_path / "a.pcap") == frames
    assert extract_pcap(tmp_path / "a.pcap").shape == (100, 23)
    # big-endian file
    be = struct.pack(">IHHiIII", 0xA1B2C3D4, 2, 4, 0, 0, 65535, 1) + \
        b"".join(struct.pack(">IIII", 0, 0, len(f), len(f)) + f for f in frames[:3])
    (tmp_path / "be.pcap").write_bytes(be)
    assert read_pcap(tmp_path / "be.pcap") == frames[:3]


def test_generate_deterministic_and_valid():
    for c in CLASSES:
        a = generate(c, 200, 3)
        assert a == generate(c, 200, 3) and all(len(f) >= 60 for f in a)


def test_dataset_shapes():
    d = load_dataset(0)
    assert d["classes"] == CLASSES
    for s in ("train", "val", "test"):
        X, y = d[f"X_{s}"], d[f"y_{s}"]
        assert X.dtype == np.uint8 and X.shape[1] == 23 and len(X) == len(y) and y.dtype == np.int64
        assert set(np.unique(y)) == set(range(5)) and X.max() <= 1

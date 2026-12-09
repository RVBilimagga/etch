"""Synthetic traffic modelled on CIC-IDS2017 families, built byte by byte as real
Ethernet + IPv4 + TCP/UDP/ICMP frames. Classes overlap on purpose (benign SYNs,
connect() scans, QUIC vs UDP floods...) so per-packet classification is not trivial.

`generate(kind, n, seed)` -> list of raw frames. IP checksums are correct, L4 checksums 0.
"""
from __future__ import annotations

import random
import struct

CLASSES = ["benign", "port_scan", "syn_flood", "udp_flood", "malformed"]
FIN, SYN, RST, PSH, ACK, URG = 1, 2, 4, 8, 16, 32
TCP, UDP, ICMP = 6, 17, 1
MAC_DST, MAC_SRC = bytes.fromhex("00163e5a1b2c"), bytes.fromhex("3c7c3f9d0e41")

OPT_LINUX_SYN = bytes.fromhex("020405b40402080a00a1b2c30000000001030307")  # MSS,SACK,TS,NOP,WS (20 B)
OPT_WIN_SYN = bytes.fromhex("020405b40103030801010402")                    # MSS,NOP,WS,NOP,NOP,SACK (12 B)
OPT_TS = bytes.fromhex("0101080a00a1b2c300d4e5f6")                         # NOP,NOP,TS (12 B)
OPT_MSS = bytes.fromhex("020405b4")                                         # nmap probe (4 B)
NMAP_TOP = [21, 22, 23, 25, 53, 80, 110, 111, 113, 135, 139, 143, 199, 443, 445, 465, 554, 587,
            993, 995, 1025, 1723, 3306, 3389, 5060, 5900, 8080, 8443, 8888, 49152]
# (os_ttl, ephemeral range, SYN options, typical SYN window)
OSES = [(64, (32768, 60999), OPT_LINUX_SYN, 64240), (128, (49152, 65535), OPT_WIN_SYN, 64240),
        (64, (49152, 65535), OPT_LINUX_SYN, 65535)]


# ---------------------------------------------------------------- packet builders
def _csum(b: bytes) -> int:
    s = sum(struct.unpack(f"!{len(b) // 2}H", b))
    s = (s >> 16) + (s & 0xFFFF)
    return ~(s + (s >> 16)) & 0xFFFF


def ipv4(src: bytes, dst: bytes, proto: int, l4: bytes, ttl: int, payload: int = 0, *, df=True,
         mf=False, frag=0, options=b"", total=None, ident=0) -> bytes:
    """Ethernet + IPv4 frame. `total` overrides the IP total-length field (to lie about it)."""
    options += b"\x00" * (-len(options) % 4)
    ihl = 5 + len(options) // 4
    body = l4 + bytes(payload)
    tl = ihl * 4 + len(body) if total is None else total
    ff = (0x4000 if df else 0) | (0x2000 if mf else 0) | (frag & 0x1FFF)
    hdr = struct.pack("!BBHHHBBH4s4s", 0x40 | ihl, 0, tl & 0xFFFF, ident & 0xFFFF, ff,
                      ttl & 0xFF, proto, 0, src, dst) + options
    hdr = hdr[:10] + struct.pack("!H", _csum(hdr)) + hdr[12:]
    frame = MAC_DST + MAC_SRC + b"\x08\x00" + hdr + body
    return frame + b"\x00" * (60 - len(frame))  # NICs pad to the 60-byte Ethernet minimum


def tcp(sport, dport, flags, window, opts=b"", seq=0, ack=0) -> bytes:
    return struct.pack("!HHIIBBHHH", sport, dport, seq, ack, (5 + len(opts) // 4) << 4,
                       flags, window, 0, 0) + opts


def udp(sport, dport, payload) -> bytes:
    return struct.pack("!HHHH", sport, dport, 8 + payload, 0)


def icmp(type_, code=0) -> bytes:
    return struct.pack("!BBHI", type_, code, 0, 0)


def arp(r) -> bytes:
    body = struct.pack("!HHBBH6s4s6s4s", 1, 0x0800, 6, 4, r.choice([1, 2]), MAC_SRC,
                       _private(r), b"\x00" * 6, _private(r))
    return (b"\xff" * 6 + MAC_SRC + b"\x08\x06" + body).ljust(60, b"\x00")


# ---------------------------------------------------------------- helpers
def _private(r) -> bytes:
    return bytes([192, 168, r.randint(0, 3), r.randint(2, 254)]) if r.random() < 0.6 else \
        bytes([10, 0, r.randint(0, 255), r.randint(2, 254)])


def _public(r) -> bytes:
    return bytes([r.choice([13, 23, 34, 52, 104, 142, 151, 172, 185, 203]), r.randint(0, 255),
                  r.randint(0, 255), r.randint(1, 254)])


def _rand_ip(r) -> bytes:
    return bytes([r.randint(1, 223), r.randint(0, 255), r.randint(0, 255), r.randint(1, 254)])


def _hops(r, os_ttl, far=True) -> int:
    return os_ttl - (r.randint(4, 22) if far else r.randint(0, 3))


def _seq(r) -> int:
    return r.getrandbits(32)


def _data_window(r) -> int:
    """Window field mid-connection (scaled, so often small)."""
    k = r.random()
    if k < 0.35:
        return r.choice([229, 501, 502, 513, 1026, 2052, 4096]) if r.random() < 0.6 else r.randint(100, 4096)
    if k < 0.65:
        return r.randint(4097, 32767)
    return r.choice([64240, 65535, 65160, 63443]) if r.random() < 0.5 else r.randint(32768, 65535)


# ---------------------------------------------------------------- per-class packet models
def benign(r, ctx) -> bytes:
    k = r.random()
    cli, srv = _private(r), _public(r)
    os_ttl, eph, syn_opts, syn_win = r.choice(OSES)
    sport = r.randint(*eph)
    if k < 0.01:
        return arp(r)
    if k < 0.03:  # ping
        size = r.choice([56, 32])
        src, dst = (cli, srv) if r.random() < 0.5 else (srv, cli)
        return ipv4(src, dst, ICMP, icmp(r.choice([0, 8])), _hops(r, os_ttl), size, df=r.random() < 0.6)
    if k < 0.033:  # traceroute probe
        return ipv4(cli, srv, UDP, udp(sport, r.randint(33434, 33534), 24), r.randint(1, 8), 24, df=False)
    if k < 0.17:  # DNS
        df = r.random() < 0.5
        if r.random() < 0.5:
            n = r.randint(17, 60)
            return ipv4(cli, srv, UDP, udp(sport, 53, n), _hops(r, os_ttl, False), n, df=df)
        n = r.randint(40, 480)
        return ipv4(srv, cli, UDP, udp(53, sport, n), _hops(r, r.choice([64, 128, 255])), n, df=df)
    if k < 0.23:  # QUIC / HTTP3
        n = r.randint(1200, 1322) if r.random() < 0.6 else r.randint(20, 90)
        if r.random() < 0.5:
            return ipv4(cli, srv, UDP, udp(sport, 443, n), _hops(r, os_ttl, False), n, df=r.random() < 0.7)
        return ipv4(srv, cli, UDP, udp(443, sport, n), _hops(r, 64), n, df=r.random() < 0.7)
    if k < 0.25:  # NTP
        return ipv4(cli, srv, UDP, udp(r.choice([123, sport]), 123, 48), _hops(r, os_ttl), 48, df=r.random() < 0.5)
    if k < 0.265:  # LAN chatter: mDNS, SSDP, NetBIOS
        p = r.choice([5353, 1900, 137, 138])
        n = r.randint(30, 300)
        return ipv4(cli, bytes([224, 0, 0, 251]), UDP, udp(p, p, n), r.choice([1, 4, 64, 128, 255]), n,
                    df=r.random() < 0.3)
    # TCP
    port = r.choices([443, 80, 22, 8080, 8443, 3306, 5432, 6379, 993, 25, 587, 3389, 445, 0],
                     [55, 15, 8, 2, 2, 2, 1, 1, 2, 1, 2, 3, 3, 3])[0]
    if port == 0:
        port = r.randint(1024, 65535)
    s = r.random()
    to_server = r.random() < 0.5
    opts = OPT_TS if os_ttl == 64 and r.random() < 0.8 else b""
    if s < 0.05:
        flags, win, opts, n, to_server = SYN, syn_win if r.random() < 0.7 else r.choice([29200, 65535, 8192]), syn_opts, 0, True
    elif s < 0.09:
        flags, win, opts, n, to_server = SYN | ACK, r.choice([65160, 28960, 65535, 64240, 8192]), syn_opts, 0, False
    elif s < 0.47:
        flags, win, n = ACK, _data_window(r), 0
    elif s < 0.84:
        flags, win, n = PSH | ACK, _data_window(r), r.randint(1, 1448) if r.random() < 0.6 else r.randint(30, 600)
    elif s < 0.93:
        flags, win, n = ACK, _data_window(r), 1448 - len(opts) + 12
    elif s < 0.98:
        flags, win, n = FIN | ACK, _data_window(r), 0
    else:
        flags, win, n = r.choice([RST, RST | ACK]), r.choice([0, _data_window(r)]), 0
    if to_server:
        return ipv4(cli, srv, TCP, tcp(sport, port, flags, win, opts, _seq(r), _seq(r)),
                    _hops(r, os_ttl, False), n, df=r.random() < 0.98)
    return ipv4(srv, cli, TCP, tcp(port, sport, flags, win, opts, _seq(r), _seq(r)),
                _hops(r, r.choice([64, 64, 128, 255])), n, df=r.random() < 0.98)


def port_scan(r, ctx) -> bytes:
    if r.random() < 0.02 or "src" not in ctx:  # new scanner campaign
        ctx.update(src=r.choice([_private(r), _public(r)]), dst=r.choice([_private(r), _public(r)]),
                   sport=r.randint(32768, 65535), os=r.choice(OSES), rand_ttl=r.random() < 0.5)
    os_ttl, eph, syn_opts, syn_win = ctx["os"]
    ttl = r.randint(37, 64) if ctx["rand_ttl"] else _hops(r, os_ttl)
    dport = r.choice(NMAP_TOP) if r.random() < 0.45 else r.randint(1, 65535)
    src, dst, sport = ctx["src"], ctx["dst"], ctx["sport"]
    k = r.random()
    if k < 0.52:  # nmap -sS half-open
        return ipv4(src, dst, TCP, tcp(sport, dport, SYN, r.choice([1024, 2048, 3072, 4096]), OPT_MSS, _seq(r)),
                    ttl, df=False, ident=r.getrandbits(16))
    if k < 0.64:  # -sT connect(): real OS stack, looks like a normal client SYN
        return ipv4(src, dst, TCP, tcp(r.randint(*eph), dport, SYN, syn_win, syn_opts, _seq(r)),
                    _hops(r, os_ttl), df=True)
    if k < 0.80:  # -sF / -sN / -sX
        flags = r.choice([FIN, 0, FIN | PSH | URG])
        return ipv4(src, dst, TCP, tcp(sport, dport, flags, 1024, b"", _seq(r)), ttl, df=False)
    if k < 0.86:  # -sA ACK scan
        return ipv4(src, dst, TCP, tcp(sport, dport, ACK, r.choice([1024, 2048, 3072, 4096]), b"", 0, _seq(r)),
                    ttl, df=False)
    if k < 0.90:  # scanned host answering: RST/ACK from closed ports
        return ipv4(dst, src, TCP, tcp(dport, sport, RST | ACK, 0, b"", 0, _seq(r)), _hops(r, 64), df=True)
    # -sU UDP scan: empty datagrams or service probes
    n = 0 if r.random() < 0.6 else r.randint(10, 50)
    dport = r.choice([53, 161, 123, 137, 500, 1900, 5353]) if n else dport
    return ipv4(src, dst, UDP, udp(sport, dport, n), ttl, n, df=False)


def syn_flood(r, ctx) -> bytes:
    if r.random() < 0.01 or "dst" not in ctx:
        ctx.update(dst=_public(r), dport=r.choices([80, 443, 8080, 22, 3389], [45, 40, 5, 5, 5])[0],
                   tool=r.choice(["hping", "random", "os"]))
    tool = ctx["tool"]
    dport = ctx["dport"] if r.random() < 0.9 else r.choice([80, 443])
    src, sport = _rand_ip(r), r.randint(1024, 65535)
    if tool == "os":  # botnet using the OS stack: looks like a real client SYN
        os_ttl, _, opts, win = r.choice(OSES)
        ttl, df = _hops(r, os_ttl), True
    else:
        opts = r.choice([b"", b"", OPT_MSS, OPT_LINUX_SYN])
        win = r.choice([64, 512, 1024, 5840, 8192, 14600, 29200, 65535]) if tool == "hping" else r.randint(0, 65535)
        ttl = r.randint(30, 255) if tool == "random" else _hops(r, r.choice([64, 128]))
        df = r.random() < 0.5
    flags = r.choices([SYN, ACK, SYN | ACK, RST], [88, 6, 3, 3])[0]
    n = r.choice([0, 0, 0, r.randint(1, 20)])
    return ipv4(src, ctx["dst"], TCP, tcp(sport, dport, flags, win, opts, _seq(r)), ttl, n, df=df,
                ident=r.getrandbits(16))


def udp_flood(r, ctx) -> bytes:
    victim = ctx.setdefault("dst", _public(r))
    k = r.random()
    sport, dport = r.randint(1024, 65535), r.randint(1, 65535)
    n = r.choice([1024, 1400, 1472, 512]) if r.random() < 0.4 else r.randint(400, 1472)
    if k < 0.10:
        n = r.randint(0, 64)
    elif k < 0.50:
        pass  # random destination port
    elif k < 0.65:  # amplification requests to UDP services
        dport, n = r.choice([53, 123, 19, 1900, 11211, 161]), r.randint(40, 1400)
    elif k < 0.82:  # reflected responses hitting the victim
        sport = r.choice([53, 123, 11211, 1900, 19])
    else:  # flooding web ports (collides with QUIC)
        dport = r.choice([80, 443])
    src = _rand_ip(r) if r.random() < 0.6 else ctx.setdefault("src", _public(r))
    ttl = r.choice([_hops(r, 64), _hops(r, 128), r.randint(30, 255)])
    return ipv4(src, victim, UDP, udp(sport, dport, n), ttl, n, df=r.random() < 0.2, ident=r.getrandbits(16))


def malformed(r, ctx) -> bytes:
    src, dst = _rand_ip(r), _public(r)
    proto = r.choices([TCP, UDP, ICMP, r.choice([0, 47, 255, 50])], [45, 20, 28, 7])[0]
    bad = set(r.sample(["frag", "opts", "flags", "ttl", "len", "port0", "dfmf"], r.choice([1, 1, 2])))
    if proto == ICMP and r.random() < 0.4:
        bad.add("frag")  # ping of death style
    if proto == TCP and r.random() < 0.5:
        bad.add("flags")
    ttl = r.randint(1, 5) if "ttl" in bad else r.choice([_hops(r, 64), _hops(r, 128), r.randint(6, 255)])
    sport = 0 if "port0" in bad and r.random() < 0.5 else r.randint(1, 65535)
    dport = 0 if "port0" in bad and sport else r.choice([80, 443, 53, 139, r.randint(1, 65535)])
    n = r.choice([0, r.randint(1, 64), r.randint(1000, 1472)])
    if proto == TCP:
        flags = r.choice([SYN | FIN, SYN | FIN | PSH | URG, SYN | RST, 0x3F, FIN | URG, URG, SYN | FIN | ACK]) \
            if "flags" in bad else r.choice([SYN, ACK, PSH | ACK])
        l4 = tcp(sport, dport, flags, r.randint(0, 65535), b"", _seq(r), _seq(r))
    elif proto == UDP:
        l4 = udp(sport, dport, n)
    elif proto == ICMP:
        l4 = icmp(r.choice([8, 0, 3, 5, 13, 17, r.randint(19, 255)]), r.randint(0, 15))
        n = r.choice([n, 1472])
    else:
        l4 = b""
    frag, mf = 0, False
    if "frag" in bad:
        mf = r.random() < 0.7
        frag = 0 if r.random() < 0.5 else r.randint(1, 8189)
        if frag:  # non-first fragment: no L4 header on the wire
            l4, n = b"", max(n, 8)
    opts = bytes([r.choice([0x07, 0x44, 0x83, 0x89, 0x94, r.randint(0, 255)])]) + \
        bytes(r.getrandbits(8) for _ in range(r.choice([3, 7, 11, 19, 35]))) if "opts" in bad else b""
    total = r.choice([r.randint(0, 27), 65535, r.randint(1500, 65000)]) if "len" in bad else None
    df = r.random() < 0.3 or "dfmf" in bad
    mf = mf or "dfmf" in bad
    return ipv4(src, dst, proto, l4, ttl, n, df=df, mf=mf, frag=frag, options=opts, total=total,
                ident=r.getrandbits(16))


GENERATORS = {"benign": benign, "port_scan": port_scan, "syn_flood": syn_flood,
              "udp_flood": udp_flood, "malformed": malformed}


def generate(kind: str, n: int, seed: int) -> list[bytes]:
    """n synthetic frames of class `kind`, deterministic in `seed`."""
    r, ctx, gen = random.Random(f"{kind}:{seed}"), {}, GENERATORS[kind]
    return [gen(r, ctx) for _ in range(n)]

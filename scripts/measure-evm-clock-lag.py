"""EVM block.timestamp vs NTP-corrected UTC (E4a3g). TESTNET ONLY: read-only public RPCs,
no keys, no transactions. How the settle deadline's clock margins in
src/adapters/clock-margin.ts were measured (docs/settlement-idempotency.md §7).

For each chain: eth_chainId is checked first; then `eth_getBlockByNumber("latest")` is polled
every POLL_S seconds for DURATION_S seconds. The first time a block number is seen, its
`timestamp` is compared with UTC (local clock + the median NTP offset, from SNTP rounds before
and after):

    lag_s       = UTC at the request's midpoint - block.timestamp   (the estimate)
    lag_upper_s = UTC when the answer was received - block.timestamp (a strict upper bound:
                  the block existed by then)

Positive = the chain's clock is behind UTC. A settle included in a block whose timestamp is
<= deadline exists in UTC at most lag later, so the margin is ceil(max lag_upper_s) over
every run: deadline = expiresAt - margin lands before expiresAt by UTC. The first block of
each chain is dropped (it was not seen when it appeared).

Usage: python3 -I scripts/measure-evm-clock-lag.py <duration_s> <poll_s> <out.json>
(E4a3g: three runs of 90, 90 and 120 s at 0.25 s on 2026-12-19.)
"""
import json
import math
import socket
import statistics
import struct
import sys
import threading
import time
import urllib.request

CHAINS = {
    "base-sepolia": ("https://sepolia.base.org", 84532),
    "robinhood-testnet": ("https://rpc.testnet.chain.robinhood.com", 46630),
    "tempo-testnet": ("https://rpc.moderato.tempo.xyz", 42431),
    "hyperevm-testnet": ("https://rpc.hyperliquid-testnet.xyz/evm", 998),
}
NTP_SERVERS = ["time.google.com", "time.cloudflare.com", "pool.ntp.org"]
NTP_EPOCH = 2208988800


def rpc(url, method, params=None):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params or []}).encode()
    req = urllib.request.Request(url, body, {"Content-Type": "application/json", "User-Agent": "clock-lag-probe"})
    with urllib.request.urlopen(req, timeout=10) as resp:
        out = json.load(resp)
    if "error" in out:
        raise RuntimeError(out["error"])
    return out["result"]


def sntp_offset(host):
    """Offset of the local clock to the server (server - local), seconds, and the round trip."""
    packet = b"\x23" + 47 * b"\0"
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        s.settimeout(5)
        t0 = time.time()
        s.sendto(packet, (host, 123))
        data, _ = s.recvfrom(512)
        t3 = time.time()

    def ts(off):
        sec, frac = struct.unpack("!II", data[off:off + 8])
        return sec - NTP_EPOCH + frac / 2**32

    t1, t2 = ts(32), ts(40)
    return ((t1 - t0) + (t2 - t3)) / 2, (t3 - t0) - (t2 - t1)


def ntp_round():
    out = {}
    for host in NTP_SERVERS:
        try:
            off, rtt = sntp_offset(host)
            out[host] = {"offset_s": round(off, 6), "rtt_s": round(rtt, 6)}
        except Exception as e:  # noqa: BLE001
            out[host] = {"error": str(e)}
    return out


def sample_chain(name, url, chain_id, duration, poll, result):
    got = int(rpc(url, "eth_chainId"), 16)
    if got != chain_id:
        result[name] = {"error": f"chain id {got}, expected {chain_id}"}
        return
    seen = {}
    errors = 0
    requests = 0
    end = time.time() + duration
    while time.time() < end:
        t0 = time.time()
        try:
            block = rpc(url, "eth_getBlockByNumber", ["latest", False])
            requests += 1
        except Exception:  # noqa: BLE001
            errors += 1
            time.sleep(1)
            continue
        t1 = time.time()
        n = int(block["number"], 16)
        if n not in seen:
            seen[n] = {"number": n, "timestamp": int(block["timestamp"], 16), "local_mid": (t0 + t1) / 2, "rtt_s": round(t1 - t0, 3)}
        time.sleep(max(0.0, poll - (time.time() - t0)))
    result[name] = {"rpc": url, "chain_id": chain_id, "requests": requests, "errors": errors, "blocks": sorted(seen.values(), key=lambda b: b["number"])}


def main():
    duration, poll, out_path = float(sys.argv[1]), float(sys.argv[2]), sys.argv[3]
    ntp_before = ntp_round()
    result = {}
    threads = [threading.Thread(target=sample_chain, args=(n, u, c, duration, poll, result)) for n, (u, c) in CHAINS.items()]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    ntp_after = ntp_round()
    offsets = [v["offset_s"] for r in (ntp_before, ntp_after) for v in r.values() if "offset_s" in v]
    ntp_offset = statistics.median(offsets)
    summary = {}
    for name, r in result.items():
        if "error" in r:
            summary[name] = r
            continue
        blocks = r["blocks"]
        # The first block seen may be old (seen at the start, not at its appearance): dropped.
        for b in blocks:
            b["utc_first_seen"] = round(b["local_mid"] + ntp_offset, 3)
            b["lag_s"] = round(b["utc_first_seen"] - b["timestamp"], 3)
            b["lag_upper_s"] = round(b["local_mid"] + b["rtt_s"] / 2 + ntp_offset - b["timestamp"], 3)
        used = blocks[1:]
        lags = [b["lag_s"] for b in used]
        uppers = [b["lag_upper_s"] for b in used]
        span = (used[-1]["number"] - used[0]["number"]) if len(used) > 1 else 0
        secs = (used[-1]["timestamp"] - used[0]["timestamp"]) if len(used) > 1 else 0
        summary[name] = {
            "blocks_seen": len(used),
            "requests": r["requests"],
            "errors": r["errors"],
            "lag_s_median": round(statistics.median(lags), 3) if lags else None,
            "lag_s_min": min(lags) if lags else None,
            "lag_s_max": max(lags) if lags else None,
            "lag_upper_s_max": max(uppers) if uppers else None,
            "margin_s": max(1, math.ceil(max(uppers))) if uppers else None,
            "rtt_s_median": round(statistics.median(b["rtt_s"] for b in used), 3) if used else None,
            "rtt_s_max": max(b["rtt_s"] for b in used) if used else None,
            "block_numbers": [used[0]["number"], used[-1]["number"]] if used else None,
            "secs_per_block_by_timestamp": round(secs / span, 3) if span else None,
        }
    report = {"duration_s": duration, "poll_s": poll, "ntp_before": ntp_before, "ntp_after": ntp_after, "ntp_offset_median_s": ntp_offset, "summary": summary, "chains": result}
    with open(out_path, "w") as f:
        json.dump(report, f, indent=1)
    print(json.dumps({k: report[k] for k in ("ntp_before", "ntp_after", "ntp_offset_median_s", "summary")}, indent=1))


if __name__ == "__main__":
    main()

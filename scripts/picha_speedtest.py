#!/usr/bin/env python3
"""Real test of every config of ONE subscription, from the Iran server: connect through the config itself and measure.

For each vless:// config of the subscription it starts a private xray CLIENT (its own process, a SOCKS port on 127.0.0.1,
nothing of the node's xray is touched), then through that config:
  - 3 small requests  -> does it connect, and the delay (ms)
  - one download      -> the speed (Mbit/s)
It uses the traffic of the subscription it is given: use a TEST user's link.

  python3 picha_speedtest.py [--mb 5] [--only <text in the name or host>] [--json] [--direct] [--save <file>] [--map name=ip ...]
  --map: test a config against another server (e.g. a new node before its DNS moves); SNI/Reality keys stay as in the subscription
The link comes from CANARY_URL in /etc/picha-monitor/env (or the environment). Nothing is printed of the link, uuid or keys.
"""
import base64, json, os, re, subprocess, sys, tempfile, time, urllib.parse, glob

SUB_NAME = "dmc.theownlypwcha.top"
PROBE = "https://www.gstatic.com/generate_204"
DOWN = "https://speed.cloudflare.com/__down?bytes=%d"
MAP = {}  # --map name=ip: the address the test connects to instead of name


def env():
    e = dict(os.environ)
    try:
        for line in open("/etc/picha-monitor/env"):
            if "=" in line and not line.startswith("#"):
                k, v = line.rstrip("\n").split("=", 1)
                e.setdefault(k, v.strip('"'))
    except OSError:
        pass
    return e


def xray_bin():
    """the node's xray lives in a container: its binary is reachable through /proc/<pid>/exe (it is only READ and run as a new process)"""
    for exe in ["/usr/local/bin/xray", "/usr/bin/xray"] + glob.glob("/proc/[0-9]*/exe"):
        try:
            if exe.startswith("/proc/") and os.path.basename(os.readlink(exe)) != "xray":
                continue
            if os.access(exe, os.X_OK):
                return exe
        except OSError:
            continue
    return None


def fetch_sub(url):
    path = url.split(SUB_NAME, 1)[1]
    path = re.sub(r"^:\d+", "", path)
    # on the Iran server: through its own front (127.0.0.1:4430); with --direct (any other machine): the public name on 443
    cmd = ["curl", "-s", "-m", "25", "-A", "v2rayNG/1.9.5"] + (["https://%s%s" % (SUB_NAME, path)] if "--direct" in sys.argv else ["--resolve", f"{SUB_NAME}:4430:127.0.0.1", f"https://{SUB_NAME}:4430{path}"])
    out = subprocess.run(cmd, capture_output=True).stdout
    try:
        return base64.b64decode(out + b"=" * (-len(out) % 4)).decode("utf-8", "replace").splitlines()
    except Exception:
        return []


def outbound(link):
    u = urllib.parse.urlsplit(link)
    q = {k: v[0] for k, v in urllib.parse.parse_qs(u.query).items()}
    net = q.get("type", "tcp"); sec = q.get("security", "none")
    stream = {"network": net, "security": sec}
    if sec == "reality":
        stream["realitySettings"] = {"serverName": q.get("sni", ""), "fingerprint": q.get("fp", "chrome"), "publicKey": q.get("pbk", ""), "shortId": q.get("sid", ""), "spiderX": q.get("spx", "")}
    elif sec == "tls":
        stream["tlsSettings"] = {"serverName": q.get("sni", u.hostname), "fingerprint": q.get("fp", "chrome"), "alpn": [a for a in q.get("alpn", "").split(",") if a]}
    if net == "xhttp":
        x = {"path": q.get("path", "/"), "mode": q.get("mode", "auto")}
        if q.get("host"): x["host"] = q["host"]
        if q.get("extra"):
            try: x["extra"] = json.loads(q["extra"])
            except ValueError: pass
        stream["xhttpSettings"] = x
    elif net == "ws":
        stream["wsSettings"] = {"path": q.get("path", "/"), "headers": {"Host": q.get("host", "")} if q.get("host") else {}}
    elif net == "grpc":
        stream["grpcSettings"] = {"serviceName": q.get("serviceName", "")}
    elif net == "tcp" and q.get("headerType") == "http":
        stream["tcpSettings"] = {"header": {"type": "http", "request": {"path": [q.get("path", "/")], "headers": {"Host": [q.get("host", "")]}}}}
    user = {"id": u.username, "encryption": q.get("encryption", "none")}
    if q.get("flow"): user["flow"] = q["flow"]
    # --map name=ip or name:port=ip:port (the second form also changes the port, e.g. to test a new tunnel on another port)
    tgt = MAP.get(f"{u.hostname}:{u.port}") or MAP.get(u.hostname) or u.hostname
    addr, port = (tgt.rsplit(":", 1)[0], int(tgt.rsplit(":", 1)[1])) if re.search(r":\d+$", tgt) else (tgt, u.port)
    moved = (addr, port) != (u.hostname, u.port)
    return {"protocol": "vless", "settings": {"vnext": [{"address": addr, "port": port, "users": [user]}]}, "streamSettings": stream}, f"{net}/{sec}", f"{u.hostname}:{u.port}" + (f"→{addr}:{port}" if moved else ""), urllib.parse.unquote(u.fragment)


def curl(port, url, max_time, out="/dev/null"):
    r = subprocess.run(["curl", "-s", "-o", out, "-m", str(max_time), "--socks5-hostname", f"127.0.0.1:{port}", "-w", "%{http_code} %{time_total} %{size_download} %{speed_download}", url], capture_output=True, text=True)
    p = (r.stdout or "000 0 0 0").split()
    return int(p[0]) if p[0].isdigit() else 0, float(p[1]), float(p[2]), float(p[3])


def test(xray, link, port, mb):
    ob, kind, hp, name = outbound(link)
    cfg = {"log": {"loglevel": "warning"}, "inbounds": [{"listen": "127.0.0.1", "port": port, "protocol": "socks", "settings": {"udp": False}}], "outbounds": [ob]}
    res = {"name": name, "kind": kind, "endpoint": hp, "ok": False, "ms": None, "mbps": None, "error": ""}
    with tempfile.TemporaryDirectory() as d:
        os.chmod(d, 0o700)
        f = os.path.join(d, "c.json"); json.dump(cfg, open(f, "w"))
        log = open(os.path.join(d, "log"), "w+")
        p = subprocess.Popen([xray, "run", "-c", f], stdout=log, stderr=log)
        try:
            time.sleep(1.2)
            if p.poll() is not None:
                log.seek(0); res["error"] = "xray client did not start: " + log.read()[-160:].replace("\n", " "); return res
            times = []
            for _ in range(3):
                code, t, _, _ = curl(port, PROBE, 10)
                if code in (204, 200): times.append(t)
            if not times:
                log.seek(0); tail = [l for l in log.read().splitlines() if "[Warning]" in l or "[Error]" in l][-1:]
                res["error"] = "no answer through the config" + (": " + re.sub(r"[0-9a-f]{8}-[0-9a-f-]{27}", "UUID", tail[0])[-150:] if tail else ""); return res
            res["ok"] = True; res["ms"] = round(min(times) * 1000); res["fails"] = 3 - len(times)
            if mb > 0:
                code, t, size, _ = curl(port, DOWN % (mb * 1000000), 25)
                if size > 100000 and t > 0: res["mbps"] = round(size * 8 / t / 1e6, 1); res["got_mb"] = round(size / 1e6, 1)
                else: res["error"] = f"download failed (http {code}, {int(size)} bytes)"
        finally:
            p.terminate()
            try: p.wait(3)
            except subprocess.TimeoutExpired: p.kill()
    return res


def main():
    a = sys.argv[1:]
    mb = int(a[a.index("--mb") + 1]) if "--mb" in a else int(env().get("SPEED_MB") or 5)
    only = a[a.index("--only") + 1] if "--only" in a else ""
    for i, x in enumerate(a):
        if x == "--map" and i + 1 < len(a) and "=" in a[i + 1]: k, v = a[i + 1].split("=", 1); MAP[k] = v
    url = env().get("CANARY_URL", "")
    if SUB_NAME not in url: sys.exit("no CANARY_URL (a TEST user's link) in /etc/picha-monitor/env")
    xray = xray_bin()
    if not xray: sys.exit("no xray binary found on this server")
    links = [l for l in fetch_sub(url) if l.startswith("vless://")]
    if not links: sys.exit("the subscription gave no vless configs")
    out = []
    for i, l in enumerate(links):
        _, _, hp, name = outbound(l)
        if only and only not in name and only not in hp: continue
        if "📊" in name: continue  # the information line of the subscription (remaining volume / days), not a real config
        r = test(xray, l, 23100 + i, mb); out.append(r)
        if "--json" not in a:
            print("%s %-30s %-14s %-40s %s" % ("OK  " if r["ok"] and not r["error"] else "FAIL", r["name"][:30], r["kind"], r["endpoint"], (f"{r['ms']}ms" if r["ms"] is not None else "") + (f"  {r['mbps']} Mbit/s" if r["mbps"] is not None else "") + (f"  ({r['error']})" if r["error"] else "") + (f"  [{r['fails']}/3 probes failed]" if r.get("fails") else "")), flush=True)
    if "--save" in a:  # what picha_monitor.sh reads (written at once, never a half file)
        dst = a[a.index("--save") + 1]; os.makedirs(os.path.dirname(dst), exist_ok=True)
        json.dump({"at": int(time.time()), "results": out}, open(dst + ".tmp", "w"), ensure_ascii=False); os.replace(dst + ".tmp", dst)
    elif "--json" in a: print(json.dumps(out, ensure_ascii=False))


if __name__ == "__main__":
    main()

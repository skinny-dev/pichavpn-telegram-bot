#!/usr/bin/env python3
"""Health checker of the «⚡ خودکار» load balancer (runs on the Iran server, service picha-lb-check).

For every country it keeps a small private xray CLIENT that goes straight to that country's tunnel port (127.0.0.1:1819x,
NOT through HAProxy) with the shared lb settings, and every 15 s makes one real request through it.
  2 failures in a row  -> the country is taken out of HAProxy (its customers move to the others)
  2 answers in a row   -> it is put back
  weight               -> new customers go mostly to the FASTEST country (smoothed delay), each stays on its country 30 min
If EVERY country fails, all are kept in (the problem is then on this side, and an empty pool helps nobody).
Credentials: the TEST user of CANARY_URL (/etc/picha-monitor/env); shared Reality settings from /etc/picha-lb/env.
State for the monitor: /var/lib/picha-lb/state.json. Nothing of the link, uuid or keys is printed.
"""
import base64, glob, json, os, re, subprocess, tempfile, threading, time, urllib.parse

SUB_NAME = "dmc.theownlypwcha.top"
PROBE = "https://www.gstatic.com/generate_204"
SOCK = "/run/haproxy/admin.sock"
STATE = "/var/lib/picha-lb/state.json"
EVERY, DOWN_AFTER, UP_AFTER = 15, 2, 2
ALPHA = 0.3        # smoothing of the measured delay (one slow probe does not move customers)
POWER = 3          # how strongly the fastest country is preferred: weight ~ (fastest / this)^POWER


def envfile(path):
    e = {}
    try:
        for line in open(path):
            if "=" in line and not line.startswith("#"):
                k, v = line.rstrip("\n").split("=", 1)
                e[k] = v.strip().strip('"')
    except OSError:
        pass
    return e


def xray_bin():
    for exe in ["/usr/local/lib/picha-lb/xray", "/usr/local/bin/xray", "/usr/bin/xray"] + glob.glob("/proc/[0-9]*/exe"):
        try:
            if exe.startswith("/proc/") and os.path.basename(os.readlink(exe)) != "xray":
                continue
            if os.access(exe, os.X_OK):
                return os.path.realpath(exe) if not exe.startswith("/proc/") else exe
        except OSError:
            continue
    return None


def canary_uuid():
    url = envfile("/etc/picha-monitor/env").get("CANARY_URL", "")
    if SUB_NAME not in url:
        return None
    path = re.sub(r"^:\d+", "", url.split(SUB_NAME, 1)[1])
    out = subprocess.run(["curl", "-s", "-m", "25", "-A", "v2rayNG/1.9.5", "--resolve", f"{SUB_NAME}:4430:127.0.0.1", f"https://{SUB_NAME}:4430{path}"], capture_output=True).stdout
    try:
        lines = base64.b64decode(out + b"=" * (-len(out) % 4)).decode("utf-8", "replace").splitlines()
    except Exception:
        return None
    for l in lines:
        if l.startswith("vless://"):
            return urllib.parse.urlsplit(l).username
    return None


def haproxy(cmd):
    try:
        return subprocess.run(["socat", "stdio", SOCK], input=cmd + "\n", capture_output=True, text=True, timeout=5).stdout
    except Exception:
        return ""


class Exit:
    def __init__(self, name, port, idx):
        self.name, self.port, self.socks = name, int(port), 23300 + idx
        self.proc, self.dir = None, None
        self.up, self.fails, self.oks, self.ms, self.applied = True, 0, 0, None, None
        self.avg, self.weight = None, 100

    def start(self, xray, uuid, lb):
        self.stop()
        self.dir = tempfile.mkdtemp(prefix="picha-lb-")
        os.chmod(self.dir, 0o700)
        cfg = {"log": {"loglevel": "none"},
               "inbounds": [{"listen": "127.0.0.1", "port": self.socks, "protocol": "socks", "settings": {"udp": False}}],
               "outbounds": [{"protocol": "vless", "settings": {"vnext": [{"address": "127.0.0.1", "port": self.port, "users": [{"id": uuid, "encryption": "none"}]}]},
                              "streamSettings": {"network": "xhttp", "security": "reality",
                                                 "realitySettings": {"serverName": lb["LB_SNI"], "fingerprint": lb.get("LB_FP", "chrome"), "publicKey": lb["LB_PBK"], "shortId": lb["LB_SID"]},
                                                 "xhttpSettings": {"path": lb.get("LB_PATH", "/"), "mode": "auto"}}}]}
        f = os.path.join(self.dir, "c.json")
        json.dump(cfg, open(f, "w"))
        self.proc = subprocess.Popen([xray, "run", "-c", f], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(3)
            except subprocess.TimeoutExpired:
                self.proc.kill()
        self.proc = None

    def probe(self):
        r = subprocess.run(["curl", "-s", "-o", "/dev/null", "-m", "6", "--socks5-hostname", f"127.0.0.1:{self.socks}", "-w", "%{http_code} %{time_total}", PROBE], capture_output=True, text=True)
        p = (r.stdout or "000 0").split()
        ok = p[0] in ("204", "200")
        self.ms = round(float(p[1]) * 1000) if ok else None
        if ok: self.avg = self.ms if self.avg is None else round(ALPHA * self.ms + (1 - ALPHA) * self.avg)
        if ok:
            self.oks += 1; self.fails = 0
            if not self.up and self.oks >= UP_AFTER: self.up = True
        else:
            self.fails += 1; self.oks = 0
            if self.up and self.fails >= DOWN_AFTER: self.up = False


def main():
    exits = [Exit(b.split(":")[0], b.split(":")[1], i) for i, b in enumerate(os.environ.get("BACKENDS", "de:18195 nl:18196 fi:18197 us:18198").split())]
    xray, uuid, got_uuid = None, None, 0
    while True:
        lb = envfile("/etc/picha-lb/env")
        if time.time() - got_uuid > 3600 or not uuid:
            u = canary_uuid()
            if u and u != uuid:
                uuid = u; xray = xray_bin()
                for e in exits: e.start(xray, uuid, lb)
                time.sleep(1.5)
            got_uuid = time.time() if u else got_uuid
        if not (uuid and xray):
            time.sleep(30); continue
        for e in exits:
            if e.proc is None or e.proc.poll() is not None:
                e.start(xray, uuid, lb); time.sleep(1)
        ts = [threading.Thread(target=e.probe) for e in exits]
        for t in ts: t.start()
        for t in ts: t.join()
        alive = [e for e in exits if e.up]
        best = min([e.avg for e in alive if e.avg] or [0]) or None
        for e in exits:
            want = "ready" if (e.up or not alive) else "maint"
            haproxy(f"set server exits/{e.name} state {want}")  # applied every round: survives a HAProxy restart
            e.applied = want
            # the faster the country (smoothed delay from this server), the bigger its share of NEW customers; 1..256
            e.weight = max(1, min(256, round(256 * (best / e.avg) ** POWER))) if (best and e.avg) else 100
            haproxy(f"set server exits/{e.name} weight {e.weight}")
        try:
            os.makedirs(os.path.dirname(STATE), exist_ok=True)
            json.dump({"at": int(time.time()), "all_down": not alive, "servers": {e.name: {"up": e.up, "in_pool": e.applied == "ready", "ms": e.ms, "avg_ms": e.avg, "weight": e.weight, "fails": e.fails} for e in exits}}, open(STATE + ".tmp", "w"))
            os.replace(STATE + ".tmp", STATE)
        except OSError:
            pass
        time.sleep(EVERY)


if __name__ == "__main__":
    main()

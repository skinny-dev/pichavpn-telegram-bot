#!/usr/bin/env bash
# Picha customer-path monitor: run on the IRAN server (the only place that sees what customers in Iran see).
# It only READS (curl, ss, systemctl is-active): nothing on the server, the panel or a customer's service is changed.
# Checks: the subscription front (nginx + redirect), the subscription link through the tunnel (443 and 8000), the panel's
# certificate, a real subscription (canary) with every config endpoint inside it, the BackPack tunnels, xray on 443, disk.
# It does NOT talk to Telegram: every round it posts its list of problems to the relay's mailbox (pasarguard/pay_relay/mon.php,
# through the subscription tunnel); the BOT reads that, shows it under «🩺 مانیتورینگ» and tells the admins when it changes.
# If this server or the tunnel dies the reports stop, and the bot reports the silence.
#   bash picha_monitor.sh            one round (what the timer does)
#   bash picha_monitor.sh --print    one round, print the result, send nothing
#   bash picha_monitor.sh --install  copy itself to /usr/local/sbin and start a systemd timer (every 5 minutes)
#   bash picha_monitor.sh --remove   stop and remove the timer
# Settings in /etc/picha-monitor/env (chmod 600, never commit it):
#   MON_KEY=...             the mailbox's write key (the panel server: /etc/picha-mon.key)
#   CANARY_URL=https://dmc.theownlypwcha.top/sub/<token of a TEST user>   optional but recommended
#   MIN_CONFIGS=5  CERT_DAYS=10  DISK_PCT=90  IGNORE_TUNNELS="name1 name2"  IGNORE_ENDPOINTS="host:port ..."
#   LOSS_PCT=40  RTT_MS=350  LOAD_PER_CORE=4   (a node is «low quality» above these, two rounds in a row)
#   SPEED_MIN=2  SPEED_MB=5   (the hourly real test, picha_speedtest.py next to this file: a config under SPEED_MIN Mbit/s is «very slow»)
#   MON_HOST=pay.theownlypwcha.top  MON_PORT=18443   (the relay's name, reached through the tunnel port on 127.0.0.1)
set -uo pipefail
DIR=/etc/picha-monitor; ENVF=$DIR/env
SUB_NAME=dmc.theownlypwcha.top
# defaults; the environment and then the settings file may override them
MON_KEY="${MON_KEY:-}"; MON_HOST="${MON_HOST:-pay.theownlypwcha.top}"; MON_PORT="${MON_PORT:-18443}"; CANARY_URL="${CANARY_URL:-}"
MIN_CONFIGS="${MIN_CONFIGS:-5}"; CERT_DAYS="${CERT_DAYS:-10}"; DISK_PCT="${DISK_PCT:-90}"; IGNORE_TUNNELS="${IGNORE_TUNNELS:-}"; IGNORE_ENDPOINTS="${IGNORE_ENDPOINTS:-}"
LOSS_PCT="${LOSS_PCT:-40}"; RTT_MS="${RTT_MS:-350}"; LOAD_PER_CORE="${LOAD_PER_CORE:-4}"; SPEED_MIN="${SPEED_MIN:-2}"; SPEED_MB="${SPEED_MB:-5}"
# shellcheck disable=SC1090
[ -r "$ENVF" ] && . "$ENVF"
MODE="${1:-run}"

case "$MODE" in
--install)
  [ "$(id -u)" = 0 ] || { echo "run as root"; exit 1; }
  install -m 755 "$0" /usr/local/sbin/picha-monitor
  mkdir -p "$DIR"; chmod 700 "$DIR"; [ -e "$ENVF" ] || { : > "$ENVF"; chmod 600 "$ENVF"; }
  cat > /etc/systemd/system/picha-monitor.service <<U
[Unit]
Description=Picha customer-path monitor (read-only checks, reported to the bot)
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/picha-monitor
Nice=10
TimeoutStartSec=150
U
  cat > /etc/systemd/system/picha-monitor.timer <<U
[Unit]
Description=Picha customer-path monitor every 5 minutes
[Timer]
OnBootSec=3min
OnUnitActiveSec=5min
AccuracySec=30s
[Install]
WantedBy=timers.target
U
  if [ -f "$(dirname "$0")/picha_speedtest.py" ]; then
    install -m 755 "$(dirname "$0")/picha_speedtest.py" /usr/local/sbin/picha-speedtest
    cat > /etc/systemd/system/picha-speedtest.service <<U
[Unit]
Description=Picha real test of every config (connect + speed through a private xray client, test user's traffic)
[Service]
Type=oneshot
ExecStart=/bin/sh -c '/usr/bin/python3 /usr/local/sbin/picha-speedtest --json --save /var/lib/picha-monitor/speed.json'
Nice=15
TimeoutStartSec=900
U
    cat > /etc/systemd/system/picha-speedtest.timer <<U
[Unit]
Description=Picha real config test every hour
[Timer]
OnBootSec=10min
OnUnitActiveSec=1h
RandomizedDelaySec=120
[Install]
WantedBy=timers.target
U
  fi
  systemctl daemon-reload; systemctl enable --now picha-monitor.timer
  [ -f /etc/systemd/system/picha-speedtest.timer ] && systemctl enable --now picha-speedtest.timer
  echo "installed: /usr/local/sbin/picha-monitor, timer every 5 minutes. Settings: $ENVF"; exit 0;;
--remove)
  systemctl disable --now picha-monitor.timer picha-speedtest.timer 2>/dev/null || true
  rm -f /etc/systemd/system/picha-monitor.service /etc/systemd/system/picha-monitor.timer /usr/local/sbin/picha-monitor /etc/systemd/system/picha-speedtest.service /etc/systemd/system/picha-speedtest.timer /usr/local/sbin/picha-speedtest; systemctl daemon-reload
  echo "removed (settings in $DIR are kept)"; exit 0;;
esac

P=()   # problems, one line each: "key|text"
add() { P+=("$1|$2"); }
has() { case " $2 " in *" $1 "*) return 0;; esac; return 1; }

# 1) the front: service, redirect, listeners
systemctl is-active --quiet picha-front || add front "nginx جلوی ۴۴۳ (picha-front) خاموش است: لینک اشتراک روی ۴۴۳/۸۰۰۰ باز نمی‌شود"
iptables -t nat -S PREROUTING 2>/dev/null | grep -q picha-front || add front_rule "قانون redirect پورت ۴۴۳ (picha-front) نیست"
for p in 4430 8000 80; do ss -ltnH "sport = :$p" | grep -q . || add "listen_$p" "چیزی روی پورت $p سرور ایران گوش نمی‌دهد"; done
ss -ltnH "sport = :443" | grep -q . || add xray "xray روی ۴۴۳ سرور ایران گوش نمی‌دهد"

# 2) the subscription path as a customer uses it (same nginx, same tunnel, the panel's own certificate is verified)
sub() { curl -s -m 20 -o /dev/null -w '%{http_code}' --resolve "$SUB_NAME:$1:127.0.0.1" "https://$SUB_NAME:$1/sub/test" 2>/dev/null || true; }
for port in 4430 8000; do
  c=$(sub $port); [ "$c" = 404 ] || { sleep 3; c=$(sub $port); }   # one retry: a single slow answer is not an outage
  [ "$c" = 404 ] || add "sub_$port" "لینک اشتراک از مسیر ایران جواب نمی‌دهد (پورت ${port/4430/443}، کد ${c:-000}): تونل sub-relay یا گرهٔ آمریکا یا پنل"
done

# 3) the certificate customers see
end=$(echo | timeout 15 openssl s_client -connect 127.0.0.1:4430 -servername "$SUB_NAME" 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)
if [ -n "$end" ]; then
  days=$(( ( $(date -d "$end" +%s) - $(date +%s) ) / 86400 ))
  [ "$days" -ge "$CERT_DAYS" ] || add cert "گواهی $SUB_NAME فقط $days روز دیگر اعتبار دارد (تمدید خودکار کار نکرده)"
fi

# 4) a real subscription: it must hold configs, and every endpoint in it must accept a connection from Iran
if [ -n "$CANARY_URL" ]; then
  path=${CANARY_URL#https://$SUB_NAME}; path=${path#:8000}
  body=$(curl -s -m 25 -A "v2rayNG/1.9.5" --resolve "$SUB_NAME:4430:127.0.0.1" -w '\n%{http_code}' "https://$SUB_NAME:4430$path" 2>/dev/null || true)
  code=${body##*$'\n'}; body=${body%$'\n'*}
  dec=$(printf '%s' "$body" | base64 -d 2>/dev/null || true)
  n=$(printf '%s\n' "$dec" | grep -cE '^(vless|vmess|trojan|ss)://')
  if [ "$code" != 200 ]; then add canary "اشتراک آزمایشی باز نشد (کد ${code:-000})"
  elif [ "$n" -lt "$MIN_CONFIGS" ]; then add canary "اشتراک آزمایشی فقط $n کانفیگ دارد (حداقل $MIN_CONFIGS)"
  else
    while read -r hp; do
      [ -n "$hp" ] || continue; has "$hp" "$IGNORE_ENDPOINTS" && continue
      h=${hp%:*}; p=${hp##*:}
      timeout 6 bash -c "</dev/tcp/$h/$p" 2>/dev/null || { sleep 2; timeout 6 bash -c "</dev/tcp/$h/$p" 2>/dev/null; } || add "ep_$hp" "کانفیگ $hp از ایران وصل نمی‌شود"
    done < <(printf '%s\n' "$dec" | grep -oE '^(vless|trojan)://[^@]+@[^?#/]+' | sed -E 's#.*@##' | sort -u)
  fi
fi

# 5) tunnels
if command -v backpack >/dev/null; then
  while read -r name state; do
    [ -n "$name" ] || continue; has "$name" "$IGNORE_TUNNELS" && continue
    [ "$state" = online ] || add "tun_$name" "تونل $name: $state"
  done < <(backpack tunnel list 2>/dev/null | awk '{print $1, $NF}')
fi

# 6) quality of every node as the Iran server sees it: ping loss and delay to the tunnel's peer, 7-day uptime, traffic right now
STATS=""
if command -v backpack >/dev/null; then
  mkdir -p /var/lib/picha-monitor
  STATS=$(backpack tunnel list --json 2>/dev/null | PREV=/var/lib/picha-monitor/traffic.json python3 -c '
import sys, json, os, time, subprocess, re
try: ts = json.load(sys.stdin)
except Exception: ts = []
prev = {}
try: prev = json.load(open(os.environ["PREV"]))
except Exception: pass
now = time.time(); cur = {"at": now, "b": {}}; out = []; pings = {}
def ping(ip):
    if ip not in pings:
        try:
            r = subprocess.run(["ping", "-c", "5", "-i", "0.3", "-W", "2", "-q", ip], capture_output=True, text=True, timeout=20).stdout
            l = re.search(r"(\d+)% packet loss", r); a = re.search(r"= [\d.]+/([\d.]+)/", r)
            pings[ip] = (int(l.group(1)) if l else 100, round(float(a.group(1))) if a else None)
        except Exception: pings[ip] = (None, None)
    return pings[ip]
for t in ts if isinstance(ts, list) else []:
    tr = t.get("traffic") or {}; name = str(t.get("name", ""))
    ip = str(tr.get("peer") or t.get("addr") or "").rsplit(":", 1)[0]
    loss, rtt = ping(ip) if re.match(r"^\d+\.\d+\.\d+\.\d+$", ip) and ip != "0.0.0.0" else (None, None)
    b = int(tr.get("bytes_in") or 0) + int(tr.get("bytes_out") or 0); cur["b"][name] = b
    mbps = None; dt = now - float(prev.get("at") or 0); pb = (prev.get("b") or {}).get(name)
    if pb is not None and 30 < dt < 3600 and b >= pb: mbps = round((b - pb) * 8 / dt / 1e6, 1)
    out.append(dict(name=name, state=t.get("state"), ip=ip, loss=loss, rtt=rtt, up7d=round(float((t.get("uptime") or {}).get("percent") or 0), 1), mbps=mbps))
json.dump(cur, open(os.environ["PREV"], "w"))
print(json.dumps(out))' 2>/dev/null || true)
  # a node that loses half of its packets, or answers very late, is a problem even while its tunnel says «online» (asked twice: this round and the last)
  while read -r name loss rtt; do
    [ -n "$name" ] || continue; has "$name" "$IGNORE_TUNNELS" && continue
    bad=""; [ "$loss" != None ] && [ "$loss" -ge "$LOSS_PCT" ] && bad="افت بسته ${loss}%"
    [ -z "$bad" ] && [ "$rtt" != None ] && [ "$rtt" -ge "$RTT_MS" ] && bad="تأخیر ${rtt}ms"
    f="/var/lib/picha-monitor/q_$name"
    if [ -n "$bad" ]; then [ -e "$f" ] && add "q_$name" "کیفیت نود $name پایین است: $bad"; : > "$f"; else rm -f "$f"; fi
  done < <(printf '%s' "$STATS" | python3 -c 'import sys, json
for t in json.load(sys.stdin):
    if t.get("state") == "online": print(t["name"], t["loss"], t["rtt"])' 2>/dev/null)
fi
LOAD=$(awk -v c="$(nproc)" '{printf "%.1f", $1 / c}' /proc/loadavg)
awk -v l="$LOAD" -v m="$LOAD_PER_CORE" 'BEGIN {exit !(l >= m)}' && add load "بار سرور ایران بالاست (load به ازای هر هسته: $LOAD)"

# 7) the hourly REAL test of every config (picha_speedtest.py writes speed.json): a config that does not connect, or is very slow
SPEED="[]"; SPEED_AT=0
if [ -s /var/lib/picha-monitor/speed.json ]; then
  SPEED_AT=$(python3 -c 'import json; print(int(json.load(open("/var/lib/picha-monitor/speed.json")).get("at", 0)))' 2>/dev/null || echo 0)
  if [ $(( $(date +%s) - SPEED_AT )) -lt 10800 ]; then   # older than 3 hours: the test itself stopped, say nothing from old numbers
    SPEED=$(python3 -c 'import json; print(json.dumps(json.load(open("/var/lib/picha-monitor/speed.json")).get("results", [])))' 2>/dev/null || echo "[]")
    while IFS=$'\t' read -r key text; do
      [ -n "$key" ] || continue; has "${key#*_}" "$IGNORE_ENDPOINTS" && continue
      add "$key" "$text"
    done < <(printf '%s' "$SPEED" | MIN="$SPEED_MIN" python3 -c '
import sys, json, os
for r in json.load(sys.stdin):
    ep = r.get("endpoint", ""); name = r.get("name", "")
    if not r.get("ok"): print("cfg_%s\tکانفیگ «%s» از ایران وصل نمی‌شود (تست واقعی)" % (ep, name))
    elif r.get("mbps") is not None and r["mbps"] < float(os.environ["MIN"]): print("slow_%s\tکانفیگ «%s» خیلی کند است: %s مگابیت" % (ep, name, r["mbps"]))' 2>/dev/null)
  fi
fi

# 7b) the «⚡ خودکار» load balancer (lb_iran.sh): only when it is installed
if systemctl is-enabled --quiet haproxy 2>/dev/null && [ -f /etc/picha-lb/env ]; then
  systemctl is-active --quiet haproxy || add lb_haproxy "لود بالانسر (HAProxy، پورت 8090) خاموش است: کانفیگ «⚡ خودکار» کار نمی‌کند"
  while IFS=$'\t' read -r key text; do [ -n "$key" ] && add "$key" "$text"; done < <(python3 -c '
import json, time
try: d = json.load(open("/var/lib/picha-lb/state.json"))
except Exception: d = {"at": 0}
if time.time() - d.get("at", 0) > 180: print("lb_check\tچک‌کنندهٔ لود بالانسر (picha-lb-check) گزارش تازه‌ای ندارد"); raise SystemExit
if d.get("all_down"): print("lb_all\tلود بالانسر: هیچ کشوری جواب نمی‌دهد (همه نگه داشته شدند)"); raise SystemExit
for cc, s in d.get("servers", {}).items():
    if not s.get("in_pool"): print("lb_%s\tلود بالانسر: کشور %s جواب نمی‌دهد و از «⚡ خودکار» کنار گذاشته شد" % (cc, cc.upper()))' 2>/dev/null)
fi

# 8) disk
use=$(df -P /| awk 'NR==2 {gsub("%","",$5); print $5}'); [ "${use:-0}" -lt "$DISK_PCT" ] || add disk "دیسک سرور ایران ${use}% پر است"

if [ "$MODE" = --print ]; then
  if [ ${#P[@]} -gt 0 ]; then echo "PROBLEMS:"; printf '%s\n' "${P[@]}" | cut -d'|' -f2- | sed 's/^/• /'; else echo "all checks passed"; fi
  echo "load per core: $LOAD"; printf '%s' "$STATS" | python3 -c 'import sys, json
for t in json.load(sys.stdin): print("  %-22s %-8s rtt=%sms loss=%s%% up7d=%s%% now=%sMbps" % (t["name"], t["state"], t["rtt"], t["loss"], t["up7d"], t["mbps"]))' 2>/dev/null
  exit 0
fi

# the report: the whole list every round (the bot compares it with the last one and tells the admins what changed)
[ -n "$MON_KEY" ] || { echo "no MON_KEY in $ENVF: nothing reported"; exit 1; }
json=$(printf '%s\n' "${P[@]:-}" | HOSTN="$(hostname)" STATS="$STATS" LOAD="$LOAD" SPEED="$SPEED" SPEED_AT="$SPEED_AT" python3 -c '
import sys, json, os, time
pr = [dict(key=k, text=t) for k, _, t in (l.rstrip("\n").partition("|") for l in sys.stdin) if k]
try: stats = json.loads(os.environ.get("STATS") or "[]")
except Exception: stats = []
try: speed = [dict(name=r.get("name", ""), kind=r.get("kind", ""), ok=bool(r.get("ok")), ms=r.get("ms"), mbps=r.get("mbps")) for r in json.loads(os.environ.get("SPEED") or "[]")]
except Exception: speed = []
print(json.dumps(dict(at=int(time.time()), host=os.environ.get("HOSTN", ""), problems=pr, stats=stats, load=os.environ.get("LOAD", ""), speed=speed, speed_at=int(os.environ.get("SPEED_AT") or 0)), ensure_ascii=False))') || { echo "could not build the report"; exit 1; }
code=$(curl -s -m 25 -o /dev/null -w '%{http_code}' --resolve "$MON_HOST:$MON_PORT:127.0.0.1" -H "X-Mon-Key: $MON_KEY" -H 'Content-Type: application/json' --data-binary "$json" "https://$MON_HOST:$MON_PORT/mon.php" 2>/dev/null || true)
[ "$code" = 200 ] || { echo "report not accepted (HTTP ${code:-000})"; exit 1; }
exit 0

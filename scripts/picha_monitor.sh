#!/usr/bin/env bash
# Picha customer-path monitor: run on the IRAN server (the only place that sees what customers in Iran see).
# It only READS (curl, ss, systemctl is-active): nothing on the server, the panel or a customer's service is changed.
# Checks: the subscription front (nginx + redirect), the subscription link through the tunnel (443 and 8000), the panel's
# certificate, a real subscription (canary) with every config endpoint inside it, the BackPack tunnels, xray on 443, disk.
# It tells the admins in Telegram only when the set of problems CHANGES (new problem / recovered) and repeats a
# still-open problem every REMIND_H hours, so it does not spam.
#   bash picha_monitor.sh            one run (what the timer does)
#   bash picha_monitor.sh --print    one run, print the result, send nothing, keep no state
#   bash picha_monitor.sh --test     send a test message to the admins
#   bash picha_monitor.sh --install  copy itself to /usr/local/sbin and start a systemd timer (every 5 minutes)
#   bash picha_monitor.sh --remove   stop and remove the timer
# Settings in /etc/picha-monitor/env (chmod 600, never commit it):
#   TG_TOKEN=...            bot token used only to SEND the alert
#   TG_CHATS="111 222"      admin chat ids
#   TG_API=https://127.0.0.1:18088   how to reach api.telegram.org from Iran (the relay port), default: direct
#   CANARY_URL=https://dmc.theownlypwcha.top/sub/<token of a test user>   optional but recommended
#   MIN_CONFIGS=5  CERT_DAYS=10  DISK_PCT=90  REMIND_H=6  IGNORE_TUNNELS="name1 name2"  IGNORE_ENDPOINTS="host:port ..."
set -uo pipefail
DIR=/etc/picha-monitor; STATE=/var/lib/picha-monitor; ENVF=$DIR/env
SUB_NAME=dmc.theownlypwcha.top
# defaults; the environment and then the settings file may override them
TG_TOKEN="${TG_TOKEN:-}"; TG_CHATS="${TG_CHATS:-}"; TG_API="${TG_API:-https://api.telegram.org}"; CANARY_URL="${CANARY_URL:-}"
MIN_CONFIGS="${MIN_CONFIGS:-5}"; CERT_DAYS="${CERT_DAYS:-10}"; DISK_PCT="${DISK_PCT:-90}"; REMIND_H="${REMIND_H:-6}"; IGNORE_TUNNELS="${IGNORE_TUNNELS:-}"; IGNORE_ENDPOINTS="${IGNORE_ENDPOINTS:-}"
# shellcheck disable=SC1090
[ -r "$ENVF" ] && . "$ENVF"
MODE="${1:-run}"

send() { # $1 = text
  [ -n "$TG_TOKEN" ] && [ -n "$TG_CHATS" ] || { echo "no TG_TOKEN/TG_CHATS in $ENVF: nothing sent"; return 1; }
  local ok=0 c resolve=()
  # through the relay the TLS name must still be api.telegram.org
  case "$TG_API" in https://127.0.0.1:*) resolve=(--resolve "api.telegram.org:${TG_API##*:}:127.0.0.1"); TG_URL="https://api.telegram.org:${TG_API##*:}";; *) TG_URL="$TG_API";; esac
  for c in $TG_CHATS; do
    curl -sS -m 20 "${resolve[@]}" -o /dev/null -w '%{http_code}' "$TG_URL/bot$TG_TOKEN/sendMessage" \
      --data-urlencode "chat_id=$c" --data-urlencode "text=$1" --data-urlencode "disable_web_page_preview=true" 2>/dev/null | grep -q '^200$' && ok=1
  done
  [ $ok = 1 ]
}

case "$MODE" in
--install)
  [ "$(id -u)" = 0 ] || { echo "run as root"; exit 1; }
  install -m 755 "$0" /usr/local/sbin/picha-monitor
  mkdir -p "$DIR" "$STATE"; chmod 700 "$DIR"; [ -e "$ENVF" ] || { : > "$ENVF"; chmod 600 "$ENVF"; }
  cat > /etc/systemd/system/picha-monitor.service <<U
[Unit]
Description=Picha customer-path monitor (read-only checks, Telegram alert on change)
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/picha-monitor
Nice=10
TimeoutStartSec=120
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
  systemctl daemon-reload; systemctl enable --now picha-monitor.timer
  echo "installed: /usr/local/sbin/picha-monitor, timer every 5 minutes. Settings: $ENVF"; exit 0;;
--remove)
  systemctl disable --now picha-monitor.timer 2>/dev/null || true
  rm -f /etc/systemd/system/picha-monitor.service /etc/systemd/system/picha-monitor.timer /usr/local/sbin/picha-monitor; systemctl daemon-reload
  echo "removed (settings in $DIR are kept)"; exit 0;;
--test) send "✅ Picha monitor: test message from $(hostname) at $(date '+%H:%M')" && echo sent || { echo "NOT sent"; exit 1; }; exit 0;;
esac

P=()   # problems, one line each: "key|text"
add() { P+=("$1|$2"); }
has() { case " $2 " in *" $1 "*) return 0;; esac; return 1; }

# 1) the front: service, redirect, listeners
systemctl is-active --quiet picha-front || add front "nginx جلوی ۴۴۳ (picha-front) خاموش است: لینک اشتراک روی ۴۴۳/۸۰۰۰ باز نمی‌شود (VPN مستقیم به xray می‌رود)"
iptables -t nat -S PREROUTING 2>/dev/null | grep -q picha-front || add front_rule "قانون redirect پورت ۴۴۳ (picha-front) نیست"
for p in 4430 8000 80; do ss -ltnH "sport = :$p" | grep -q . || add "listen_$p" "چیزی روی پورت $p گوش نمی‌دهد"; done
ss -ltnH "sport = :443" | grep -q . || add xray "xray روی ۴۴۳ گوش نمی‌دهد"

# 2) the subscription path as a customer uses it (same nginx, same tunnel, the panel's own certificate is verified)
sub() { curl -s -m 20 -o /dev/null -w '%{http_code}' --resolve "$SUB_NAME:$1:127.0.0.1" "https://$SUB_NAME:$1/sub/test" 2>/dev/null || true; }
for port in 4430 8000; do
  c=$(sub $port); [ "$c" = 404 ] || { sleep 3; c=$(sub $port); }   # one retry: a single slow answer is not an outage
  [ "$c" = 404 ] || add "sub_$port" "لینک اشتراک از مسیر ایران جواب نمی‌دهد (پورت ${port/4430/443}، کد ${c:-000}): تونل sub-relay یا گرهٔ آمریکا یا پنل"
done
c=$(curl -s -m 20 -o /dev/null -w '%{http_code}' --resolve "$SUB_NAME:8000:127.0.0.1" "https://$SUB_NAME:8000/dashboard/" 2>/dev/null || true)
[ "$c" = 200 ] || add panel "پنل PasarGuard جواب نمی‌دهد (dashboard کد ${c:-000})"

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

# 6) disk
use=$(df -P / | awk 'NR==2 {gsub("%","",$5); print $5}'); [ "${use:-0}" -lt "$DISK_PCT" ] || add disk "دیسک سرور ایران ${use}% پر است"

keys=$(printf '%s\n' "${P[@]:-}" | cut -d'|' -f1 | grep . | sort | tr '\n' ' ')
text=$(printf '%s\n' "${P[@]:-}" | cut -d'|' -f2- | grep . | sed 's/^/• /')
if [ "$MODE" = --print ]; then [ -n "$keys" ] && { echo "PROBLEMS:"; echo "$text"; } || echo "all checks passed"; exit 0; fi

mkdir -p "$STATE"; prev=$(cat "$STATE/keys" 2>/dev/null || true); last=$(cat "$STATE/sent_at" 2>/dev/null || echo 0); now=$(date +%s)
if [ "$keys" != "$prev" ]; then
  if [ -z "$keys" ]; then msg="✅ Picha: همهٔ بررسی‌ها دوباره سالم است ($(date '+%H:%M'))"
  else msg="🚨 Picha: مشکل در مسیر مشتری ($(date '+%H:%M'))"$'\n'"$text"; fi
  send "$msg" && { printf '%s' "$keys" > "$STATE/keys"; echo "$now" > "$STATE/sent_at"; }   # state moves only when the admins really got it
elif [ -n "$keys" ] && [ $(( now - last )) -ge $(( REMIND_H * 3600 )) ]; then
  send "⏰ Picha: هنوز حل نشده"$'\n'"$text" && echo "$now" > "$STATE/sent_at"
fi
date +%s > "$STATE/last_run"
exit 0

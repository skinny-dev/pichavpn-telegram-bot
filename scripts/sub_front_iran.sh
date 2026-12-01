#!/usr/bin/env bash
# Run on the IRAN server (the one where xray holds port 443). It does NOT touch xray, the panel or the system nginx.
# It puts a small SEPARATE nginx (TCP "stream", nothing is decrypted) in front of port 443 by an iptables REDIRECT:
#   TLS name dmc.theownlypwcha.top  → the subscription (through the BackPack tunnel: 127.0.0.1:18443 → relay → panel)
#   any other name (the VPN)        → 127.0.0.1:443 = xray, exactly as before
# Port 8000 and 80 go to the tunnel too (old :8000 links, certificate renewal).
# Fail-safe: the redirect exists ONLY while this nginx runs (systemd ExecStartPost/ExecStopPost); if it stops, traffic goes straight to xray again.
#   bash sub_front_iran.sh test <YOUR_IP>   only connections FROM your IP are redirected (to try it); everybody else is untouched
#   bash sub_front_iran.sh on               everybody
#   bash sub_front_iran.sh off              stop and remove everything that was redirected (instant rollback)
#   bash sub_front_iran.sh status
set -euo pipefail
MODE="${1:-status}"; SRC="${2:-}"
SUB_NAME="${SUB_NAME:-dmc.theownlypwcha.top}"
# more names served by the same panel server (the old-links redirect site): same road as the subscription
EXTRA_NAMES="${EXTRA_NAMES-fa-bot.theownlypwcha.top}"
DIR=/etc/picha-front; UNIT=/etc/systemd/system/picha-front.service; RULE=/usr/local/sbin/picha-front-rule
[ "$(id -u)" = 0 ] || { echo "run as root"; exit 1; }

rule_cmd() { # add|del
  local src=""; [ -s "$DIR/src" ] && src="-s $(cat "$DIR/src")"
  case "$1" in
    add) iptables -t nat -C PREROUTING -p tcp --dport 443 $src -m comment --comment picha-front -j REDIRECT --to-ports 4430 2>/dev/null || iptables -t nat -I PREROUTING 1 -p tcp --dport 443 $src -m comment --comment picha-front -j REDIRECT --to-ports 4430 ;;
    del) while iptables -t nat -S PREROUTING | grep -q picha-front; do iptables -t nat -S PREROUTING | grep picha-front | head -1 | sed 's/^-A/-D/' | xargs iptables -t nat; done ;;
  esac
}
status() {
  systemctl is-active picha-front 2>/dev/null | sed 's/^/service: /' || true
  iptables -t nat -S PREROUTING | grep picha-front || echo "redirect: none (443 goes straight to xray)"
}

case "$MODE" in
status) status; exit 0;;
off)
  systemctl stop picha-front 2>/dev/null || true; systemctl disable picha-front 2>/dev/null || true
  rule_cmd del 2>/dev/null || true
  echo "off: the redirect is removed, 443 goes straight to xray"; status; exit 0;;
test|on) ;;
*) echo "usage: $0 test <your ip> | on | off | status"; exit 1;;
esac
[ "$MODE" = test ] && { [ -n "$SRC" ] || { echo "test needs your IP:  bash $0 test 1.2.3.4"; exit 1; }; }

echo "==> 1/5 the tunnel ports must answer (BackPack tunnel to the relay)"
code=$(curl -sk -m 10 -o /dev/null -w '%{http_code}' --resolve "$SUB_NAME:18443:127.0.0.1" "https://$SUB_NAME:18443/sub/test" || true)
[ "$code" = 404 ] || { echo "STOP: 127.0.0.1:18443 answered '$code' (expected 404). The tunnel/relay is not up yet; nothing was changed."; exit 1; }
echo "    ok (404 from the panel through the tunnel)"
ss -ltn "sport = :443" | grep -q . || { echo "STOP: nothing listens on 443 here (xray?)"; exit 1; }
for p in 4430 80 8000; do ss -ltnH "sport = :$p" | grep -q . && ! systemctl is-active --quiet picha-front && { echo "STOP: port $p is already in use here; nothing was changed."; ss -ltnp | grep -E ":$p\b" || true; exit 1; }; done

echo "==> 2/5 nginx (a separate instance, the system one is not touched)"
command -v nginx >/dev/null || { DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nginx libnginx-mod-stream >/dev/null; systemctl disable --now nginx >/dev/null 2>&1 || true; }
MOD=$(ls /usr/lib/nginx/modules/ngx_stream_module.so 2>/dev/null || true); [ -n "$MOD" ] || { echo "STOP: the nginx stream module is missing (apt install libnginx-mod-stream)"; exit 1; }
mkdir -p "$DIR"
if [ "$MODE" = test ]; then echo "$SRC" > "$DIR/src"; else : > "$DIR/src"; fi
cat > "$DIR/nginx.conf" <<CONF
load_module $MOD;
worker_processes auto;
worker_rlimit_nofile 200000;
pid /run/picha-front.pid;
error_log /var/log/picha-front.log warn;
events { worker_connections 65536; }
stream {
  map \$ssl_preread_server_name \$picha_backend {
    $SUB_NAME 127.0.0.1:18443;
$(for n in $EXTRA_NAMES; do echo "    $n 127.0.0.1:18443;"; done)
    default   127.0.0.1:443;
  }
  server { listen 4430; ssl_preread on; proxy_pass \$picha_backend; proxy_connect_timeout 8s; }
  server { listen 8000; proxy_pass 127.0.0.1:18000; proxy_connect_timeout 8s; }
  server { listen 80;   proxy_pass 127.0.0.1:18080; proxy_connect_timeout 8s; }
}
CONF
nginx -t -c "$DIR/nginx.conf"

echo "==> 3/5 the service (the redirect lives and dies with it)"
cat > "$RULE" <<'RULE'
#!/usr/bin/env bash
# picha-front-rule add|del : the 443 redirect to the front nginx (port 4430)
DIR=/etc/picha-front; src=""; [ -s "$DIR/src" ] && src="-s $(cat "$DIR/src")"
case "$1" in
  add) iptables -t nat -C PREROUTING -p tcp --dport 443 $src -m comment --comment picha-front -j REDIRECT --to-ports 4430 2>/dev/null || iptables -t nat -I PREROUTING 1 -p tcp --dport 443 $src -m comment --comment picha-front -j REDIRECT --to-ports 4430 ;;
  del) while iptables -t nat -S PREROUTING | grep -q picha-front; do iptables -t nat -S PREROUTING | grep picha-front | head -1 | sed 's/^-A/-D/' | xargs iptables -t nat; done; true ;;
esac
RULE
chmod 755 "$RULE"
cat > "$UNIT" <<U
[Unit]
Description=Picha front (subscription by SNI in front of 443)
After=network-online.target
[Service]
Type=simple
ExecStart=$(command -v nginx) -c $DIR/nginx.conf -g 'daemon off;'
ExecStartPost=/bin/sh -c 'sleep 1; $RULE add'
ExecStopPost=$RULE del
Restart=always
RestartSec=2
LimitNOFILE=1048576
[Install]
WantedBy=multi-user.target
U
systemctl daemon-reload

echo "==> 4/5 start nginx WITHOUT the redirect, and check both paths before any customer is moved"
systemctl stop picha-front 2>/dev/null || true; rule_cmd del 2>/dev/null || true
$(command -v nginx) -c "$DIR/nginx.conf" -g 'daemon off;' & NG=$!; sleep 2
c1=$(curl -sk -m 10 -o /dev/null -w '%{http_code}' --resolve "$SUB_NAME:4430:127.0.0.1" "https://$SUB_NAME:4430/sub/test" || true)
c2=$(curl -sk -m 10 -o /dev/null -w '%{http_code}' --resolve "www.digikala.com:4430:127.0.0.1" "https://www.digikala.com:4430/" || true)
kill $NG 2>/dev/null || true; wait $NG 2>/dev/null || true
echo "    subscription name → $c1 (expected 404)   other name (VPN path to xray) → $c2 (any code except 000)"
[ "$c1" = 404 ] && [ "$c2" != 000 ] || { echo "STOP: a check failed; no redirect was installed, 443 is as it was."; exit 1; }

echo "==> 5/5 turning it on ($MODE)"
systemctl enable --now picha-front
sleep 2; status
if [ "$MODE" = test ]; then echo "TEST MODE: only $SRC is redirected. Try dmc from that IP, then run:  bash $0 on   (or off to undo)"; else echo "ON for everybody. Undo any time:  bash $0 off"; fi

#!/usr/bin/env bash
# Run on the IRAN server. The «⚡ خودکار» config: ONE config that is spread over several countries, with failover.
#   customer → Iran :8090 (HAProxy, plain TCP, nothing is decrypted)
#            → 127.0.0.1:1819x (a port added to each country's BackPack tunnel, "1819x=8095")
#            → that node's inbound lb-<cc> on 8095 (same Reality key / sni / path on every node, so any node accepts the same config)
# New customers go to the fastest country (weights from the measured delay); each stays on its country for 30 min (stick on source IP). picha-lb-check makes a real request through every country
# every 15 s and takes a dead one out of the pool (its customers move to the others), and puts it back when it answers again.
# Nothing of xray, port 443 or the existing tunnels' own ports is touched by this script.
#   bash lb_iran.sh install     install / update HAProxy + the checker (keys from /etc/picha-lb/env)
#   bash lb_iran.sh status
#   bash lb_iran.sh remove      stop and remove both (the customers of «⚡ خودکار» lose it; nothing else changes)
set -euo pipefail
MODE="${1:-status}"
DIR=/etc/picha-lb; CFG=/etc/haproxy/haproxy.cfg
LB_PORT="${LB_PORT:-8090}"
# name  local port (the tunnel's extra port on this server)
BACKENDS="${BACKENDS:-de:18195 nl:18196 fi:18197 us:18198}"
[ "$(id -u)" = 0 ] || { echo "run as root"; exit 1; }

status() {
  systemctl is-active haproxy picha-lb-check 2>/dev/null | paste -sd' ' | sed 's/^/haproxy, checker: /' || true
  [ -S /run/haproxy/admin.sock ] && echo "show servers state exits" | socat stdio /run/haproxy/admin.sock 2>/dev/null | awk 'NR>2 && NF>6{print "  "$4, ($7==0?"in pool":"TAKEN OUT")}' || true
  [ -s /var/lib/picha-lb/state.json ] && cat /var/lib/picha-lb/state.json && echo
  echo "connections on :$LB_PORT: $(ss -tnH state established "( sport = :$LB_PORT )" | wc -l)"
}

case "$MODE" in
status) status; exit 0;;
remove)
  systemctl disable --now picha-lb-check 2>/dev/null || true
  systemctl disable --now haproxy 2>/dev/null || true
  echo "removed: :$LB_PORT is closed"; exit 0;;
install) ;;
*) echo "usage: $0 install | status | remove"; exit 1;;
esac

[ -s "$DIR/env" ] || { echo "STOP: $DIR/env (LB_PBK, LB_SID, LB_SNI) is missing"; exit 1; }
ss -ltnH "sport = :$LB_PORT" | grep -q . && ! systemctl is-active --quiet haproxy && { echo "STOP: port $LB_PORT is in use"; exit 1; }
command -v haproxy >/dev/null && command -v socat >/dev/null || NEEDRESTART_SUSPEND=1 DEBIAN_FRONTEND=noninteractive apt-get install -y -qq haproxy socat >/dev/null

{
cat <<C
global
  log /dev/log local0 warning
  maxconn 200000
  stats socket /run/haproxy/admin.sock mode 600 level admin expose-fd listeners
defaults
  mode tcp
  log global
  option tcpka
  timeout connect 5s
  timeout client 2h
  timeout server 2h
frontend lb
  bind :$LB_PORT
  default_backend exits
backend exits
  # new customers go to the FASTEST country (weights set every 15 s by picha-lb-check from the measured delay);
  # a customer stays on the same country for 30 min of activity, so a session is never split; a dead country is skipped
  balance roundrobin
  stick-table type ip size 500k expire 30m
  stick on src
C
for b in $BACKENDS; do echo "  server ${b%%:*} 127.0.0.1:${b##*:} weight 100"; done
} > "$CFG.new"
haproxy -c -f "$CFG.new" >/dev/null
mv "$CFG.new" "$CFG"
mkdir -p /etc/systemd/system/haproxy.service.d /var/lib/picha-lb
printf '[Service]\nLimitNOFILE=1048576\n' > /etc/systemd/system/haproxy.service.d/picha.conf

install -m 755 "$(dirname "$0")/picha_lb_check.py" /usr/local/sbin/picha-lb-check
# a private copy of the xray binary for the checker's clients (the node's own xray restarts, its /proc path does not last)
XP=$(pgrep -x xray | head -1); [ -n "$XP" ] && install -D -m 755 "/proc/$XP/exe" /usr/local/lib/picha-lb/xray
cat > /etc/systemd/system/picha-lb-check.service <<U
[Unit]
Description=Picha load balancer health checker (real request through every country)
After=haproxy.service
[Service]
Environment="BACKENDS=$BACKENDS"
ExecStart=/usr/bin/python3 /usr/local/sbin/picha-lb-check
Restart=always
RestartSec=5
[Install]
WantedBy=multi-user.target
U
systemctl daemon-reload
systemctl enable haproxy >/dev/null 2>&1
if systemctl is-active --quiet haproxy; then systemctl reload haproxy; else systemctl restart haproxy; fi
systemctl enable picha-lb-check >/dev/null 2>&1; systemctl restart picha-lb-check
sleep 2; status

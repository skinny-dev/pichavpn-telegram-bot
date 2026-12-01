#!/usr/bin/env bash
# Subscription relay for Iran: run this on a NODE whose IP Iran lets through (e.g. an Aeza node), NOT on the panel server.
# It forwards ports 80, 443 and 8000 (plain TCP, nothing is decrypted) to the panel server, so the panel keeps its own certificate and Apache/PasarGuard stay as they are.
# Then dmc.<domain> is pointed (DNS A record) to THIS node: old links https://dmc…:8000/sub/… and new ones https://dmc…/sub/… work again from Iran, customers do nothing.
#   bash sub_relay.sh [BACKEND_IP]        BACKEND_IP defaults to 168.222.43.226 (the panel server)
#   bash sub_relay.sh --check             only tells whether ports 80/443/8000 are free here
# Safe order: it refuses to start if a port is in use (a VLESS inbound on 443, for instance) and tests the config before nginx is (re)loaded.
set -euo pipefail
BACKEND="${1:-168.222.43.226}"
# listen ports (default 80/443/8000). Behind a BackPack tunnel whose Iran side must use free ports: P80=18080 P443=18443 P8000=18000 bash sub_relay.sh
P80="${P80:-80}"; P443="${P443:-443}"; P8000="${P8000:-8000}"
[ "$(id -u)" = 0 ] || { echo "run as root"; exit 1; }
busy=""
for p in $P80 $P443 $P8000; do
  if ss -ltnH "sport = :$p" | grep -q . && ! ss -ltnpH "sport = :$p" | grep -q nginx; then busy="$busy $p"; fi
done
if [ "${1:-}" = "--check" ]; then [ -z "$busy" ] && echo "ports 80, 443, 8000 are free: this node can be the relay" || echo "in use here:$busy (see: ss -ltnp)"; exit 0; fi
[ -z "$busy" ] || { echo "ERROR: port(s)$busy already in use on this node; pick another node (or free them). Nothing was changed."; ss -ltnp | grep -E ":(80|443|8000)\b" || true; exit 1; }
echo "==> installing nginx with the stream module"
DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nginx libnginx-mod-stream >/dev/null
rm -f /etc/nginx/sites-enabled/default   # the default site would take port 80
cat > /etc/nginx/picha-relay.conf <<CONF
# managed by sub_relay.sh: TCP relay to the panel server (TLS is NOT terminated here)
stream {
  server { listen ${P80};   proxy_pass ${BACKEND}:80;   proxy_connect_timeout 8s; }
  server { listen ${P443};  proxy_pass ${BACKEND}:443;  proxy_connect_timeout 8s; }
  server { listen ${P8000}; proxy_pass ${BACKEND}:8000; proxy_connect_timeout 8s; }
}
CONF
# appended at the END of nginx.conf (main context): the stream module is loaded by the include at the top, so the stream block must come after it
grep -q "picha-relay.conf" /etc/nginx/nginx.conf || printf '\ninclude /etc/nginx/picha-relay.conf;\n' >> /etc/nginx/nginx.conf
nginx -t   # a bad config stops the script here, the running nginx (if any) is untouched
systemctl enable nginx >/dev/null 2>&1 || true
systemctl restart nginx
command -v ufw >/dev/null && ufw status | grep -q active && { ufw allow ${P80}/tcp; ufw allow ${P443}/tcp; ufw allow ${P8000}/tcp; } || true
echo "==> test through the relay (from this node, the answer comes from the panel):"
curl -sk -m 10 -o /dev/null -w "  443:  http=%{http_code} (404 is normal for /sub/test)\n" --resolve dmc.theownlypwcha.top:443:127.0.0.1 https://dmc.theownlypwcha.top/sub/test || echo "  443: FAILED"
curl -sk -m 10 -o /dev/null -w "  8000: http=%{http_code}\n" --resolve dmc.theownlypwcha.top:8000:127.0.0.1 https://dmc.theownlypwcha.top:8000/sub/test || echo "  8000: FAILED"
echo "==> next: from the IRAN server run (NODE_IP = this node's IP):"
echo "    curl -sS -m 10 -k -o /dev/null -w 'http=%{http_code} tls=%{time_appconnect}s\\n' --resolve dmc.theownlypwcha.top:443:NODE_IP https://dmc.theownlypwcha.top/sub/test"
echo "    then, only if it answers, change the DNS A record of dmc.theownlypwcha.top to NODE_IP."

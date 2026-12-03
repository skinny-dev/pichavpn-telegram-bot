#!/usr/bin/env bash
# The restarting half of the «⚡ خودکار» load balancer, ONE country per run, from the laptop (Git Bash):
#   bash lb_rollout.sh de      (then nl, fi, us — one at a time, read the output between)
# Per country: the shared inbound lb-<cc> on port 8095 is added to its core (ONE xray restart on that node, a few seconds),
# the port <1819x>=8095 is added to its tunnel on the Iran server (ONE tunnel restart, a few seconds),
# then a real test of that country's existing tunnel config and of the new path.
# Needs on the panel: endpoints/tmp_lb.js (temporary, never deployed) and /root/picha-lb.env. Backups: /root/core-backup-<id>-lb-*.json (panel),
# /root/<tunnel>.toml.before-lb (Iran).
lb_country() {
  local id=$1 src=$2 cc=$3 tun=$4 lport=$5 testhost=$6
  echo "===== $cc: core $id ($src) → lb-$cc"
  ssh -o ConnectTimeout=20 -J root@82.148.231.199 root@168.222.43.226 "bash -s" <<EOF 2>&1 | tr -d '\r' | tail -2
set -a; . /root/picha-lb.env; set +a
cd ~/picha-serverless-main/tgcloud 2>/dev/null || cd ~/picha-serverless-main
umask 077; docker exec pasarguard-postgresql-1 psql -U pasarguard -d pasarguard -At -c "select config::text from core_configs where id=$id" </dev/null > /root/core-backup-$id-lb-\$(date +%H%M).json
npx tgcloud run endpoints/tmp_lb "{\"id\":$id,\"src\":\"$src\",\"cc\":\"$cc\",\"priv\":\"\$LB_PRIV\",\"pub\":\"\$LB_PBK\",\"sid\":\"\$LB_SID\"}" 2>&1 | tail -1
sleep 15; npx tgcloud run endpoints/tmp_lb '{"op":"nodes"}' 2>&1 | tail -1
EOF
  echo "----- $cc: tunnel $tun gets $lport=8095"
  ssh -o ConnectTimeout=20 root@95.38.38.14 "bash -s" <<EOF 2>&1 | tr -d '\r'
f=/etc/backpack/$tun.toml
grep -q '"$lport=8095"' \$f || { cp -a \$f /root/$tun.toml.before-lb; python3 - \$f <<'P'
import re,sys
p=sys.argv[1]; s=open(p).read()
s2=re.sub(r'(ports\s*=\s*\[)', r'\1\n    "$lport=8095",', s, count=1)
assert s2!=s; open(p,'w').write(s2)
P
}
grep -A4 '^ports' \$f | tr '\n' ' '; echo
systemctl restart backpack-$tun; sleep 8
backpack tunnel list --json | python3 -c "import json,sys;[print(t['name'],t['state'],t['detail']) for t in json.load(sys.stdin) if t['name']=='$tun']"
ss -ltnH "sport = :$lport" | grep -q . && echo "listening on $lport" || echo "NOT listening on $lport"
sleep 35
/usr/local/sbin/picha-speedtest --only $testhost --mb 3 2>&1 | tail -1
python3 -c "import json;d=json.load(open('/var/lib/picha-lb/state.json'));print('lb checker:',d['servers']['$cc'])"
EOF
}

case "${1:-}" in
  de) lb_country 6  germany-tun           de de-reverse          18195 gold. ;;
  nl) lb_country 16 netherlands-tun-yotta nl nl-reverse          18196 guardian. ;;
  fi) lb_country 12 finland-hetzner-tun   fi finland-aeza-hybrid 18197 assets. ;;
  us) lb_country 17 usa-tun-hetzner       us usa-reverse         18198 archon. ;;
  *) echo "usage: bash lb_rollout.sh de|nl|fi|us" ;;
esac

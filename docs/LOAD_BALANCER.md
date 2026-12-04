# «⚡ خودکار» load balancer

One config in every subscription (host «⚡ خودکار (بهترین سرور)», id 89, first in the list) that is spread over
Germany, Netherlands, Finland and USA, with automatic failover. Installed 2026-12-03.

```
customer ─► Iran 95.38.38.14:8090  HAProxy (TCP only, nothing decrypted, fastest country first, sticky 30 min by source IP)
              ├─► 127.0.0.1:18195 ─ de-reverse tunnel ─► DE node :8095 (inbound lb-de)
              ├─► 127.0.0.1:18196 ─ nl-reverse        ─► NL node :8095 (lb-nl)
              ├─► 127.0.0.1:18197 ─ finland-aeza-hybrid ► FI node :8095 (lb-fi)
              └─► 127.0.0.1:18198 ─ usa-reverse       ─► USA node :8095 (lb-us)
```

- The four `lb-*` inbounds are xhttp + Reality with the SAME key, shortId, sni `play.google.com` and path `/`,
  so one client config is accepted by every node. All four tags are in the group «Picha».
  The private key is in `/root/picha-lb.env` on the panel server; the public half in `/etc/picha-lb/env` on Iran.
- `picha-lb-check` (Iran) makes a real request through every country every 15 s: 2 failures → taken out of HAProxy
  (its customers move to the others), 2 answers → back in. If every country fails, all stay in.
  State: `/var/lib/picha-lb/state.json`. `picha-monitor` alerts in the bot when a country is out or the checker is silent.
- **Fastest first (2026-12-03):** the checker smooths each country's delay (from Iran, the only leg that differs between
  countries) and sets HAProxy weights `256 × (fastest / this)^3`; new customers go mostly to the fastest, each stays on its
  country for 30 min of activity (`stick on src`), existing connections are never moved. Before: `/root/haproxy.cfg.before-weights` (Iran).
- Poland is not in the pool (slowest tunnel, different tunnel type).

## Commands (Iran)
```
bash /root/lb_iran.sh status     # pool + checker state + connections on 8090
bash /root/lb_iran.sh remove     # stop HAProxy + checker (the «⚡ خودکار» config stops working; nothing else changes)
```

## Rollback, fully
1. Panel → Hosts → disable «⚡ خودکار (بهترین سرور)».
2. Iran: `bash /root/lb_iran.sh remove`.
3. Optional (each is one restart): remove `lb-*` from the group «Picha» and from the 4 cores
   (backups `/root/core-backup-<id>-lb-*.json` on the panel), and the `1819x=8095` line from the 4 tunnels
   (backups `/root/<tunnel>.toml.before-lb` on Iran).

## Adding a country
Same as `scripts/lb_rollout.sh` does: inbound `lb-<cc>` on 8095 in its core (copy of its xhttp tunnel inbound with the
shared Reality settings), a free `<local>=8095` port on its tunnel, the tag in group «Picha», and `<cc>:<local>` in
`BACKENDS` of `lb_iran.sh`, then `bash lb_iran.sh install`.

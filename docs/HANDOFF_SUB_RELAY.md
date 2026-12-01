# Handoff: make the subscription link reachable from Iran (run from the owner's laptop, which has SSH to every server)

Repo: `skinny-dev/pichavpn-telegram-bot`, branch `claude/picha-bot-farsi-restore-uwlwar`. Scripts used here are in `scripts/`.

## The problem
Customers in Iran cannot fetch `https://dmc.theownlypwcha.top/sub/<token>` (and the old `:8000` links): the app says "connection timed out". The server is healthy from abroad (200, valid base64, 2 VLESS Reality configs). From the Iran server (95.38.38.14) both 443 and 8000 on the panel time out (TLS never starts); both panel IPs (168.222.43.253 old, 168.222.43.226 new, same VM) are blocked on some Iranian networks. Changing IPs inside the provider does not last.

## The idea (decided with the owner)
Serve the subscription from the SAME Iran IP the VPN already uses (`brutal.theownlypwcha.top` = 95.38.38.14), so "VPN works but subscription does not" cannot happen.
Path: `customer → Iran:443 (separate nginx, SNI split) → BackPack tunnel (127.0.0.1:18443) → relay nginx on a foreign node → panel`.
TLS is NOT terminated on the way (plain TCP relay): the certificate stays on the panel, its renewal (HTTP-01 on port 80) keeps working through the relayed port 80.
Old `:8000` links and new 443 links both work; customers change nothing. Then DNS `dmc.theownlypwcha.top` A → 95.38.38.14.

## Servers (facts found)
- Panel: `168.222.43.226` (prompt `root@ubuntu`), PasarGuard in docker, Apache vhosts for dmc/panel/pay. Project folder for the cloud bot: `~/picha-serverless-main` (`npx tgcloud …`).
- Iran: `95.38.38.14` (prompt `vps8395-oed1qwmy`). **xray listens on `*:443`** (it is a PasarGuard node, `xray -c stdin:`, config pushed by the panel: do NOT change it). Ports 80 and 8000 are free. sshd on 22, but foreign → Iran:22 is closed (firewall).
- Nodes (PasarGuard hybrid, xray on 443 too): pl-aeza `2.56.126.231` (hostname `surprised-violet`), Finland `94.228.168.219`, USA `82.148.231.199`, NL `79.137.196.234`, Germany `178.83.45.241`. A node called `attractive-peach` (IP not recorded yet) has nginx relay installed with the DEFAULT ports (80/443/8000).
- BackPack tunnels go node → Iran (reverse). Its create form REFUSES port 443 ("already in use on this server"); use high ports.

## What is left, in this order
1. On the foreign node that will be the tunnel peer: `P80=18080 P443=18443 P8000=18000 bash scripts/sub_relay.sh` (the script refuses if a port is in use and tests the config; expect 404 from the panel for `/sub/test`).
2. In BackPack on the Iran server: create a tunnel to that node forwarding TCP `18443`, `18000`, `18080` (same number on both sides); apply it on the node (`backpack link apply '…'`). Do not touch the existing tunnels.
3. On Iran, check: `curl -sk --resolve dmc.theownlypwcha.top:18443:127.0.0.1 https://dmc.theownlypwcha.top:18443/sub/test` → must print 404.
4. On Iran: `bash scripts/sub_front_iran.sh test <owner's Iranian IP>` — it checks both paths BEFORE installing anything, installs a separate nginx (4430) + an iptables REDIRECT only for that source IP, and a systemd unit that removes the redirect if nginx stops. Verify from that IP that the real link opens and that the VPN still connects. Rollback: `bash scripts/sub_front_iran.sh off`.
5. Only after step 4 is clean and the owner agrees: `bash scripts/sub_front_iran.sh on`, then change DNS `dmc` A record to `95.38.38.14`. Confirm with the owner before step 5 (it touches the VPN entrance).
6. Then: old `fa-bot.theownlypwcha.top/sub/<id>` links (DNS still points at a deleted server): `scripts/sub_map.sh` + `pasarguard/apache-sub-redirect.conf` (see `pasarguard/README.md` §3/§5).

## Rules
- Never change xray / the panel core config / existing tunnels. No outage for customers. Ask before anything that touches the VPN entrance (step 5).
- Customer subscription tokens and the owner's keys are secrets: do not paste them into chats or commit them.
- The owner is tired and in Iran; keep the questions few and each step one command.

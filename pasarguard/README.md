# PasarGuard server: subscription page and old links

## 1) Persian subscription page (dmc.theownlypwcha.top/sub/…)
On the PasarGuard server:
```
mkdir -p /var/lib/pasarguard/templates/subscription
curl -fsSL -o /var/lib/pasarguard/templates/subscription/index.html \
  https://fa-bot.theownlypwcha.top/pasarguard/templates/subscription/index.html
grep -q '^CUSTOM_TEMPLATES_DIRECTORY' /opt/pasarguard/.env || echo 'CUSTOM_TEMPLATES_DIRECTORY="/var/lib/pasarguard/templates/"' >> /opt/pasarguard/.env
grep -q '^SUBSCRIPTION_PAGE_TEMPLATE' /opt/pasarguard/.env || echo 'SUBSCRIPTION_PAGE_TEMPLATE="subscription/index.html"' >> /opt/pasarguard/.env
cd /opt/pasarguard && docker compose up -d
```
Apps still receive their configs; the page is only what a browser sees.

## 2) New links straight from the panel
On the bot server: `php scripts/sub_mode.php native`

## 3) Old links (fa-bot…/sub/<order>) when the bot server goes away
0. check first (from the project folder where `npx tgcloud` works): `npx tgcloud run endpoints/admin_report '{"tool":"sub_links"}'` — it says whether the bot domain answers and what links customers get
1. build the map WITHOUT the old PHP server: in the project folder `bash sub_map.sh` (scripts/sub_map.sh; it asks the bot for every order and the panels for every user's link) → `picha-sub-map.txt`; copy it to the PasarGuard server as /etc/apache2/picha-sub-map.txt (it holds private links: chmod 600, delete the local copy). Run it again later to include newer orders.
2. PasarGuard server: certificate for fa-bot.theownlypwcha.top, then `cp apache-sub-redirect.conf /etc/apache2/sites-available/picha-sub.conf && a2enmod rewrite ssl && a2ensite picha-sub && apache2ctl configtest && systemctl reload apache2`
3. point fa-bot.theownlypwcha.top to the PasarGuard server's IP.

## 4) Subscription links on the standard port (443) + a certificate that renews
Customers' links look like `https://dmc.theownlypwcha.top:8000/sub/<token>`; port 8000 is blocked or throttled on some networks, so an app imports an EMPTY subscription («Sub (0)»). The certificate behind it (`/var/lib/pasarguard/certs/dmc…`, issued once by hand) is NOT managed by certbot, so it simply expires. Fix both, adding things only (nothing existing changes). **Order matters: never enable the 443 site before the certificate exists — Apache then refuses to reload (and would not start after a reboot).**
1. port 80 for the host, only for the Let's Encrypt challenge:
   `curl -fsSL -o /etc/apache2/sites-available/picha-dmc-http.conf https://raw.githubusercontent.com/skinny-dev/pichavpn-telegram-bot/claude/picha-bot-farsi-restore-uwlwar/pasarguard/apache-dmc-http.conf` then `a2ensite picha-dmc-http && apache2ctl configtest` and, only after «Syntax OK», `systemctl reload apache2`
2. certbot certificate (renews by itself with certbot.timer): `certbot certonly --webroot -w /var/www/html -d dmc.theownlypwcha.top` — afterwards `ls /etc/letsencrypt/live/dmc.theownlypwcha.top/` must show fullchain.pem and privkey.pem
3. the hook that hands every renewal to the panel (port 8000) and reloads Apache:
   `curl -fsSL -o /etc/letsencrypt/renewal-hooks/deploy/pasarguard-dmc.sh https://raw.githubusercontent.com/skinny-dev/pichavpn-telegram-bot/claude/picha-bot-farsi-restore-uwlwar/pasarguard/certbot-deploy-hook.sh && chmod +x /etc/letsencrypt/renewal-hooks/deploy/pasarguard-dmc.sh`
   run it once now (a fresh certificate for 8000 too; the panel restarts for a few seconds): `RENEWED_LINEAGE=/etc/letsencrypt/live/dmc.theownlypwcha.top RENEWED_DOMAINS=dmc.theownlypwcha.top /etc/letsencrypt/renewal-hooks/deploy/pasarguard-dmc.sh`
4. `a2enmod ssl proxy proxy_http headers rewrite`
5. `curl -fsSL -o /etc/apache2/sites-available/picha-dmc.conf https://raw.githubusercontent.com/skinny-dev/pichavpn-telegram-bot/claude/picha-bot-farsi-restore-uwlwar/pasarguard/apache-dmc-sub.conf`
6. `a2ensite picha-dmc && apache2ctl configtest && systemctl reload apache2` (reload only after «Syntax OK»; undo: `a2dissite picha-dmc && systemctl reload apache2`)
7. test: `curl -sI https://dmc.theownlypwcha.top/sub/<a real token>` → `200`; also from an Iranian vantage point (check-host.net, TCP 443)
8. only then switch the bot: `npx tgcloud run endpoints/admin_panel_url '{"name":"<panel name>","sub_url":"https://dmc.theownlypwcha.top"}'` — «سرویس‌های من» then shows 443 links. Old :8000 links keep working.
9. `certbot renew --cert-name dmc.theownlypwcha.top --dry-run` should pass; the old expired `bot.theownlypwcha.top` certificate is unused (Apache's default vhost uses it): `certbot delete --cert-name bot.theownlypwcha.top` once nothing needs it.


## 5. Subscription relay for Iran (when the panel's IP range is blocked from Iran)
Symptom: from the Iran server `curl https://dmc…/sub/…` times out on 443 AND 8000 (TLS never starts), while it answers from abroad. Changing the IP inside the same provider does not last.
Fix without moving the panel: a TCP relay on a node whose IP Iran lets through (`scripts/sub_relay.sh`, nginx stream, nothing decrypted) forwarding 80/443/8000 to the panel; then the DNS A record of `dmc` points to that node.
Old links (`:8000`) and new ones (443) both work again, customers do nothing, the certificate and its renewal (HTTP-01 on port 80) stay on the panel server because port 80 is relayed too.
Check first (`bash sub_relay.sh --check`) that 80/443/8000 are free on the node (a VLESS inbound on 443 is the usual conflict). Test from the Iran server with `--resolve dmc…:443:NODE_IP` BEFORE changing the DNS.

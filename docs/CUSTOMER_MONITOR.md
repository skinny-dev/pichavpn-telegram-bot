# Customer-path monitor

Two small watchers. Both only READ; neither changes an order, a user, a panel setting or a tunnel.

## 1) In the bot (cloud): cron job `custmon`, every 5 minutes
Code: `serverless-bot/tgcloud/lib/custmon.js`, registered in `lib/cron.js`. Test: `serverless-bot/test/custmon_test.mjs` (needs no export).

| check | how | alarm |
|---|---|---|
| subscription host of every ACTIVE panel | GET `https://<linksubx host>/sub/monitor`, any answer below 500 is «up» (the request walks DNS → Iran front → tunnel → relay → panel) | after 2 failed rounds |
| panel API (buying and renewing need it) | `panelGet(name, '/api/system')` | after 2 failed rounds |
| nodes | `panelGet(name, '/api/nodes')`, any status except `connected` / `disabled` | after 2 failed rounds, by node name |
| purchases / renewals | 3 or more lines in kv `log:order_failures` within 15 minutes | at once |

- Told to every `administrator` (direct message), once when it breaks and once when it is back. State: kv `custmon:state`.
- Off switch: kv `custmon:off` = `1`.
- The bot's cron runs when updates arrive, so «every 5 minutes» is a minimum, not a clock.
- The cloud reaches ports 80/443 only and sits outside Iran: it cannot tell that a config port is closed from Iran. That is what part 2 is for.

## 2) On the Iran server: `scripts/picha_monitor.sh` (systemd timer, every 5 minutes)
What only a machine inside Iran sees: the front nginx and its redirect, the subscription through the tunnel on 443 and 8000 (certificate verified), the certificate's days left, a real subscription (canary) with a TCP connect to every config endpoint in it, the BackPack tunnels, xray on 443, disk.

It does not talk to Telegram. Every round it posts its whole list of problems to the relay's mailbox (`pasarguard/pay_relay/mon.php` on the panel server, reached through the subscription tunnel as `pay.theownlypwcha.top:18443` on 127.0.0.1). The bot's `custmon` job reads the last report and:
- tells the admins at once about a new problem («از داخل ایران: …»), and once when it has left a fresh report;
- reports the silence itself when no report arrived for 20 minutes (the Iran server, the tunnel or the monitor is down).

```
bash picha_monitor.sh --print     # one round, prints, sends nothing
bash picha_monitor.sh --install   # /usr/local/sbin/picha-monitor + timer
bash picha_monitor.sh --remove
```
Settings in `/etc/picha-monitor/env` on the Iran server (chmod 600, never committed): `MON_KEY` (the mailbox's write key, the same text as `/etc/picha-mon.key` on the panel server, root:www-data 640), `CANARY_URL` (the link of a TEST user, not a customer's), `IGNORE_TUNNELS`, `IGNORE_ENDPOINTS`.
The mailbox is one file next to the payment relay (`index.php` is not touched); the bot reads it with the relay key it already has (`config:pay_relay_url` / `config:pay_relay_key`), so the bot needs no new setting.

## 3) Seeing it in the bot
Administrators: the «🩺 مانیتورینگ» button of the admin keyboard, or `/monitor`. It shows every group (subscription link, panel, nodes, orders, from inside Iran), what is open, when the last check ran, and a «🔄 بررسی همین حالا» button. Code: `serverless-bot/tgcloud/lib/admin/monitor.js`. All alarms are sent by the same bot.

## Found on 2026-12-01 with the first dry run
- `immortal.theunrealpicha.ir:5555` (the Netherlands tunnel config) resolves to the Dutch node itself (`79.137.196.234`) where 5555 is closed; the tunnel listens on the Iran server (`95.38.38.14:5555`). The record should point at the Iran server.
- BackPack tunnel `ozzy-ir-sto` is offline.

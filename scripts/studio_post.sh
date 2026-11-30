#!/usr/bin/env bash
# Put a ready post file (growth/content/*.json) into the Studio, and send it, from the project folder (where `npx tgcloud` is logged in).
#   bash studio_post.sh <file.json> [--bot] [--bot-only <post-id>] [--send <post-id>] [--live]
#     (no flags)   imports the posts as DRAFTS and shows the Studio state: nothing is sent
#     --bot        also tick «bot users» on the imported posts (default: the file decides; the outage file is channel only)
#     --bot-only <id>  the post <id> already went to the channel (or is a draft): make a copy «<id>-bot» for the bot's USERS only and send it now (needs live). Use this when a post reached the channel but not the bot.
#     --send <id>  «send now» for that post (the same as the Mini App button). Needs the mode to be live to reach the channel.
#     --live       switch the Studio mode to live first (otherwise sim: only a preview to the administrators)
# The posts must pass the Studio rules (tone, buttons); a post that does not is refused with the reason.
set -euo pipefail
FILE="${1:?usage: studio_post.sh <file.json> [--bot] [--send <post-id>] [--live]}"; shift || true
SEND=""; BOT=""; LIVE=""; BOTONLY=""
while [ $# -gt 0 ]; do case "$1" in --send) SEND="$2"; shift 2;; --bot) BOT=1; shift;; --bot-only) BOTONLY="$2"; shift 2;; --live) LIVE=1; shift;; *) echo "unknown option $1"; exit 1;; esac; done
# BF_END=<unix time>  (the blackfriday tool prints end_epoch): the placeholder __END__ in a post becomes that deadline in Persian (Tehran time) and offerEnds is set
INPUT=$(BF_END="${BF_END:-}" node -e '
const f = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
if (process.env.BF_END) {
  const t = Number(process.env.BF_END);
  const when = new Date(t * 1000).toLocaleString("fa-IR-u-ca-persian", { timeZone: "Asia/Tehran", weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
  for (const p of f.posts) { p.text = String(p.text).replaceAll("__END__", when); if (p.kind === "offer") p.offerEnds = t; }
}
const o = { tool: "studio", import: f.posts, replace: f.posts.map((p) => p.id) }; // a draft with the same id is REPLACED (so a new audience applies); a sent or scheduled post is never touched
if (process.argv[2]) o.toBot = true;
if (process.argv[3]) o.mode = "live";
if (process.argv[4]) o.send_now = [process.argv[4]];
if (process.argv[5]) { o.bot_copy = [process.argv[5]]; o.send_now = [process.argv[5].replace(/-bot$/, "") + "-bot"]; o.mode = "live"; delete o.import; delete o.replace; }
process.stdout.write(JSON.stringify(o));
' "$FILE" "$BOT" "$LIVE" "$SEND" "$BOTONLY")
npx tgcloud run endpoints/admin_report "$INPUT"

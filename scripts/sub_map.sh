#!/usr/bin/env bash
# Build the old-subscription-link map «<order> <panel link>» from the serverless bot (no PHP server needed).
# Run inside the project folder (where `npx tgcloud` is logged in):   bash sub_map.sh [output file, default picha-sub-map.txt]
# Then copy the file to the PasarGuard server as /etc/apache2/picha-sub-map.txt (pasarguard/README.md §3).
# The file holds every customer's private panel link: keep it private, never commit it, delete the local copy after copying.
set -euo pipefail
OUT="${1:-picha-sub-map.txt}"
: > "$OUT"
off=0; lines=0; missing=0
for i in $(seq 1 600); do
  raw=$(npx tgcloud run endpoints/admin_report "{\"tool\":\"sub_links\",\"map\":true,\"offset\":$off}") || { echo "tgcloud failed at offset $off"; exit 1; }
  res=$(printf '%s\n' "$raw" | node -e '
    const fs = require("fs"), out = process.argv[1]
    const s = fs.readFileSync(0, "utf8")
    const line = s.split("\n").find((l) => l.startsWith("< "))
    if (!line) { console.error("no result from the bot:\n" + s); process.exit(2) }
    const o = Function("\"use strict\"; return (" + line.slice(2).replace(/\s+\d+ms\s*$/, "") + ")")()
    if (/\.\.\. \d+ more/.test(String(o.text))) { console.error("a page was cut by the CLI; lower max_chars"); process.exit(3) }
    if (o.text) fs.appendFileSync(out, o.text + "\n")
    console.log(JSON.stringify({ next: o.next, count: o.count, missing: o.missing, errors: o.errors, total: o.total, skipped: o.skipped || [], panels: o.panels || {} }))
  ' "$OUT") || exit 1
  next=$(printf '%s' "$res" | node -e 'const o=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(o.next===null?"":o.next)')
  c=$(printf '%s' "$res" | node -e 'const o=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(o.count)')
  m=$(printf '%s' "$res" | node -e 'const o=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(o.missing)')
  err=$(printf '%s' "$res" | node -e 'const o=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log((o.errors||[]).join("; "))')
  [ -z "$err" ] || { echo "an ACTIVE panel did not answer: $err"; exit 1; }
  sk=$(printf '%s' "$res" | node -e 'const o=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log((o.skipped||[]).join("; "))')
  [ -z "$sk" ] || [ -n "${SHOWN_SKIP:-}" ] || { echo "skipped (not active): $sk"; SHOWN_SKIP=1; }
  if [ "$off" = 0 ]; then echo "panels (users on the panel / links found on this page): $(printf '%s' "$res" | node -e 'const o=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(JSON.stringify(o.panels))')"; fi
  lines=$((lines + c)); missing=$((missing + m))
  echo "offset $off: +$c lines (total $lines, without a live service: $missing)"
  [ -n "$next" ] || break
  off=$next
done
chmod 600 "$OUT"
echo "done: $lines links in $OUT ($missing orders have no live service on the panel). Copy it to the PasarGuard server, then delete the local copy."

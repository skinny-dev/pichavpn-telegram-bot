// The old-link map from a PasarGuard-like panel whose LIST endpoint has no subscription_url (the real one): usernames from the list, each link from the single-user endpoint,
// 8 at a time; disabled panels are skipped; orders without a live user are «missing»; pages stay under the CLI's print limit.
//   node --no-warnings --import ./register.mjs sub_map_test.mjs <export dir>
import http from 'node:http'
import { seed } from './seed.mjs'
import { db } from 'sdk'
import { sql } from 'sdk/db'
let fails = 0
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' ' + extra}`); if (!ok) fails++ }
await seed(process.argv[2])
await import('../tgcloud/lib/bot.js')
const AR = (await import('../tgcloud/endpoints/admin_report.js')).default
// a fake panel: 130 users u0..u129, the list has NO subscription_url, the single-user endpoint has it
let hits = { list: 0, one: 0 }, inflight = 0, maxInflight = 0
const server = http.createServer((req, res) => {
  const send = (o, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)) }
  if (req.method === 'POST' && req.url === '/api/admin/token') { req.resume(); return send({ access_token: 'T', token_type: 'bearer' }) }
  if (req.url.startsWith('/api/users?')) { hits.list++; const q = new URLSearchParams(req.url.split('?')[1]); const off = +q.get('offset'), lim = +q.get('limit'); const all = Array.from({ length: 130 }, (_, i) => ({ username: 'u' + i })); return send({ users: all.slice(off, off + lim), total: 130 }) }
  const m = /^\/api\/user\/(u\d+)$/.exec(req.url)
  if (m) { hits.one++; inflight++; maxInflight = Math.max(maxInflight, inflight); return setTimeout(() => { inflight--; send({ username: m[1], subscription_url: '/sub/TOKEN_' + m[1] }) }, 15) }
  send({ detail: 'Not Found' }, 404)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = 'http://127.0.0.1:' + server.address().port
const name = (await db.get(sql`SELECT name_panel FROM marzban_panel LIMIT 1`)).name_panel
await db.run(sql`UPDATE marzban_panel SET url_panel = ${base}, status = 'active', type = 'marzban', linksubx = 'https://dmc.example.org', datelogin = NULL WHERE name_panel = ${name}`)
await db.run(sql`DELETE FROM invoice`)
const ins = (id, user, loc) => db.run(sql`INSERT INTO invoice (id_invoice, id_user, username, Service_location, time_sell, Status) VALUES (${id}, '1', ${user}, ${loc}, '1', 'active')`)
for (let i = 0; i < 100; i++) await ins('o' + String(i).padStart(3, '0'), 'u' + i, name)   // 100 orders, users u0..u99 exist
for (let i = 0; i < 20; i++) await ins('p' + String(i).padStart(3, '0'), 'gone' + i, name)  // 20 orders whose user was deleted
await ins('z001', 'u5', 'a panel that is not in the table')                                  // an order on an unknown panel
let off = 0, lines = [], missing = 0, pages = 0, info = null
for (let k = 0; k < 20; k++) {
  const r = await AR({ tool: 'sub_links', map: true, offset: off }, {})
  pages++; lines.push(...(r.text ? r.text.split('\n') : [])); missing += r.missing; info = info || r.panels
  check(`page ${pages}: under the print limit (${r.text.length} chars)`, r.text.length <= 9000)
  if (r.next === null) break
  off = r.next
}
check('the map has one line per order whose user exists (100), as «order link» with the host of the sub link setting (443)', lines.length === 100 && lines[0] === 'o000 https://dmc.example.org/sub/TOKEN_u0' && lines.every((l) => /^[A-Za-z0-9_-]+ https:\/\/dmc\.example\.org\/sub\/TOKEN_u\d+$/.test(l)), `${lines.length} ${lines[0]}`)
check('orders of deleted users and of an unknown panel are counted as missing (21)', missing === 21, String(missing))
check('the link came from the single-user endpoint (the list had none), 8 at a time at most', hits.one >= 100 && maxInflight <= 8 && maxInflight >= 2, JSON.stringify({ ...hits, maxInflight }))
check('every page said how many users the panel has and how many were looked up', info && info[name] && info[name].users_on_panel === 130, JSON.stringify(info))
// a disabled panel is skipped, its orders are missing
await db.run(sql`UPDATE marzban_panel SET status = 'disable' WHERE name_panel = ${name}`)
const sk = await AR({ tool: 'sub_links', map: true, offset: 0 }, {})
check('a disabled panel is skipped (reported), its orders are missing, nothing leaks', sk.count === 0 && sk.skipped.length === 1 && /disable/.test(sk.skipped[0]) && sk.text === '')
// the shape check works with a list without links, hides the token
await db.run(sql`UPDATE marzban_panel SET status = 'active' WHERE name_panel = ${name}`)
const dg = await AR({ tool: 'sub_links' }, {})
const shape = dg.panels.find((p) => p.name === name).link_shape
check('the link shape comes from the first user and shows no token: https://dmc.example.org/sub/<token>', shape && shape.shape === 'https://dmc.example.org/sub/<token>' && shape.port === 443 && !JSON.stringify(shape).includes('TOKEN_u0'), JSON.stringify(shape))
server.close()
console.log(fails ? `\n${fails} FAILED` : '\nall passed'); process.exit(fails ? 1 : 0)

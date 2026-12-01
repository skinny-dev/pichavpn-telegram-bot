// Customer-path monitor: the administrators hear about a broken subscription host / panel / node / failing orders once, and once when it is back.
//   node --no-warnings --import ./register.mjs custmon_test.mjs            (needs no export: it makes its own rows)
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { seed } from './seed.mjs'
import { db } from 'sdk'
import { sql } from 'sdk/db'
let fails = 0
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' ' + extra}`); if (!ok) fails++ }
await seed(process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'custmon-')))
const M = await import('../tgcloud/lib/custmon.js')
const kvSet = (k, v) => db.run(sql`INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (${k}, ${v}, 0)`)
const kvGet = async (k) => (await db.get(sql`SELECT value FROM kv WHERE key = ${k}`))?.value ?? null
await db.run(sql`DELETE FROM marzban_panel`)
await db.run(sql`DELETE FROM kv WHERE key LIKE 'custmon:%' OR key = 'log:order_failures'`)
await db.run(sql`INSERT INTO marzban_panel (code_panel, name_panel, status, url_panel, linksubx) VALUES ('1', 'main', 'active', 'https://panel.example', 'https://sub.example')`)
await db.run(sql`INSERT INTO marzban_panel (code_panel, name_panel, status, url_panel, linksubx) VALUES ('2', 'old', 'disabled', 'https://dead.example', '')`)

const world = { sub: true, system: true, nodes: [{ id: 1, name: 'fi', status: 'connected' }, { id: 2, name: 'nl', status: 'connected' }, { id: 3, name: 'spare', status: 'disabled' }] }
const asked = []
const probes = {
  reach: async (url) => { asked.push(url); return world.sub ? { ok: true } : { ok: false, reason: 'timeout' } },
  system: async (name) => { asked.push('system:' + name); return world.system ? { version: '1' } : { error: 'fetch failed' } },
  nodes: async () => world.nodes,
}
const sent = []; const notify = async (t) => { sent.push(t) }
const run = () => M.custMonRun(notify, probes)

await run()
check('all healthy: nobody is told', sent.length === 0, JSON.stringify(sent))
check('only the ACTIVE panel is checked, and its subscription host on /sub/…', asked.includes('system:main') && !asked.includes('system:old') && asked.includes('https://sub.example/sub/monitor'), JSON.stringify(asked))

world.sub = false
await run()
check('one failed check tells nobody (a single timeout is not an outage)', sent.length === 0)
await run()
check('two in a row: one alarm that names the subscription host and the reason', sent.length === 1 && sent[0].startsWith('🚨') && /sub\.example/.test(sent[0]) && /timeout/.test(sent[0]), JSON.stringify(sent))
await run(); await run()
check('no repeat while it stays down', sent.length === 1)
world.sub = true
await run()
check('back: told once', sent.length === 2 && sent[1].startsWith('✅') && /sub\.example/.test(sent[1]), JSON.stringify(sent))

// a node goes down: named; a disabled node is never an alarm
sent.length = 0
world.nodes[1].status = 'error'; world.nodes[1].message = 'connection refused'
await run(); await run()
check('a node that is not connected is reported by name', sent.length === 1 && /«nl»/.test(sent[0]) && /connection refused/.test(sent[0]) && !/spare/.test(sent[0]), JSON.stringify(sent))
world.nodes[1].status = 'connected'
await run()
check('the node coming back is reported', sent.length === 2 && sent[1].startsWith('✅') && /«nl»/.test(sent[1]))

// the panel itself down: ONE alarm (not one per node), and the nodes are not asked
sent.length = 0
world.system = false
await run(); await run()
check('panel API down: a single line about the panel', sent.length === 1 && /پنل «main»/.test(sent[0]) && !/نود/.test(sent[0]), JSON.stringify(sent))
world.system = true
await run()
check('panel back: told, and no false «node is back»', sent.length === 2 && /پنل «main»/.test(sent[1]) && !/نود/.test(sent[1]), JSON.stringify(sent))

// failing orders: 3 within 15 minutes → at once (no second round needed); old lines do not count
sent.length = 0
const t = Math.floor(Date.now() / 1000)
const line = (at, reason) => JSON.stringify({ at, kind: 'buy', user: '1', service: 's', price: 1, payment: '', panel: 'main', reason })
await kvSet('log:order_failures', [line(t - 5000, 'old'), line(t - 60, 'x'), line(t - 30, 'panel said <no>')].join('\n') + '\n')
await run()
check('two recent failures (and an old one): nobody is told', sent.length === 0, JSON.stringify(sent))
await kvSet('log:order_failures', [line(t - 60, 'x'), line(t - 30, 'y'), line(t - 5, 'panel said <no>')].join('\n') + '\n')
await run()
check('three recent failures: told at once, with the last reason, HTML-safe', sent.length === 1 && /خرید \/ تمدید/.test(sent[0]) && /panel said &lt;no&gt;/.test(sent[0]), JSON.stringify(sent))
await run()
check('not repeated', sent.length === 1)
await kvSet('log:order_failures', '')
await run()
check('orders fine again: told once', sent.length === 2 && sent[1].startsWith('✅'))

// our own probe breaking is never an alarm, and never a false recovery
sent.length = 0
const boom = { reach: async () => { throw new Error('Not supported') }, system: async () => { throw new Error('Not supported') }, nodes: async () => { throw new Error('Not supported') } }
await M.custMonRun(notify, boom); await M.custMonRun(notify, boom); await M.custMonRun(notify, boom)
check('a probe that throws alarms nobody', sent.length === 0, JSON.stringify(sent))

// the off switch
world.sub = false
await kvSet('custmon:off', '1')
await run(); await run(); await run()
check('custmon:off = 1: nothing is checked or sent', sent.length === 0)
await kvSet('custmon:off', '0')
await run(); await run()
check('switched on again: the outage is reported', sent.length === 1 && sent[0].startsWith('🚨'))
check('the text for the admins lists what is down', /1 مشکل/.test(await M.custMonText()) && /sub\.example/.test(await M.custMonText()), await M.custMonText())

// a failing send must not make the same alarm come back every round
world.sub = true; await run(); sent.length = 0
world.system = false
const bad = async () => { throw new Error('telegram down') }
await M.custMonRun(bad, probes).catch(() => {}); await M.custMonRun(bad, probes).catch(() => {})
check('the state is saved before telling (a failed send is not retried forever)', JSON.parse(await kvGet('custmon:state'))['panel:main'].ok === false)
process.exit(fails ? 1 : 0)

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
// ---------- the Iran server's report (relayed): problems are told at once, a problem that left a FRESH report is «back», silence is a problem
await db.run(sql`DELETE FROM kv WHERE key = 'custmon:state'`)
world.sub = true; world.system = true; sent.length = 0
let rep = null
const ip = { ...probes, iran: async () => rep }
const irun = () => M.custMonRun(notify, ip)
const T = () => Math.floor(Date.now() / 1000)
await irun()
check('no relay / no mailbox: nothing about Iran is said', sent.length === 0 && !('iran:silent' in JSON.parse(await kvGet('custmon:state'))))
rep = { received: 0, report: null }
await irun()
check('the Iran monitor never reported (not installed): still nothing', sent.length === 0)
rep = { received: T() - 60, report: { problems: [] } }
await irun()
check('a fresh, empty report: all fine, nobody told', sent.length === 0 && JSON.parse(await kvGet('custmon:state'))['iran:silent'].ok === true)
rep = { received: T() - 30, report: { problems: [{ key: 'ep_immortal.example:5555', text: 'کانفیگ immortal.example:5555 از ایران وصل نمی‌شود' }, { key: 'tun_x', text: 'تونل x: <offline>' }] } }
await irun()
check('problems seen from Iran are told at once, in one message, HTML-safe', sent.length === 1 && /از داخل ایران/.test(sent[0]) && /immortal\.example:5555/.test(sent[0]) && /&lt;offline&gt;/.test(sent[0]), JSON.stringify(sent))
rep = { ...rep, received: T() - 10 }
await irun()
check('the same report again: no repeat', sent.length === 1)
rep = { received: T() - 5, report: { problems: [{ key: 'tun_x', text: 'تونل x: <offline>' }] } }
await irun()
check('one of them left the report: told as back, the other stays quiet', sent.length === 2 && sent[1].startsWith('✅') && /immortal/.test(sent[1]) && !/تونل x/.test(sent[1]), JSON.stringify(sent))
rep = { received: T() - 5000, report: { problems: [] } }
await irun()
check('silence (no report for long) is itself an alarm, and what was open is not called solved', sent.length === 3 && sent[2].startsWith('🚨') && /گزارشی از سرور ایران نرسیده/.test(sent[2]) && JSON.parse(await kvGet('custmon:state'))['iran:tun_x']?.ok === false, JSON.stringify(sent))
await irun()
check('silence is not repeated', sent.length === 3)
rep = { received: T() - 5, report: { problems: [] } }
await irun()
check('reports are back and clean: everything is closed in one message', sent.length === 4 && sent[3].startsWith('✅') && /مانیتور سرور ایران/.test(sent[3]) && /تونل x/.test(sent[3]), JSON.stringify(sent))
const thrower = { ...probes, iran: async () => { throw new Error('HTTP 502') } }
await M.custMonRun(notify, thrower); await M.custMonRun(notify, thrower)
check('the relay not answering is not reported as an Iran problem (gatehealth watches the relay)', sent.length === 4, JSON.stringify(sent))

// ---------- the admin view: «🩺 مانیتورینگ» / /monitor, and «check now»
const { adminMonitorRoutes, MONITOR_BTN } = await import('../tgcloud/lib/admin/monitor.js')
const { calls } = await import('sdk')
rep = { received: T() - 5, report: { problems: [{ key: 'tun_x', text: 'تونل x: offline' }] } }
await irun()
const c = { adminRow: { rule: 'administrator' }, from_id: '7001', text: '/monitor', datain: '' }
calls.length = 0
let handled = false
for (const r of adminMonitorRoutes) if (await r(c)) { handled = true; break }
const viewText = String(calls.find(([m]) => /sendmessage/i.test(m))?.[1]?.text ?? '')
check('/monitor shows the open problem, the healthy groups and a check-now button', handled && /1 مشکل باز/.test(viewText) && /تونل x/.test(viewText) && /لینک اشتراک/.test(viewText) && JSON.stringify(calls).includes('cm_check'), viewText.slice(0, 300))
const c2 = { adminRow: { rule: 'administrator' }, from_id: '7001', text: MONITOR_BTN, datain: '' }
calls.length = 0; handled = false
for (const r of adminMonitorRoutes) if (await r(c2)) { handled = true; break }
check('the keyboard button opens the same view', handled && calls.some(([m]) => /sendmessage/i.test(m)))
const c3 = { adminRow: { rule: 'Seller' }, from_id: '7002', text: '/monitor', datain: '' }
handled = false
for (const r of adminMonitorRoutes) if (await r(c3)) { handled = true; break }
check('only administrators see it', handled === false)
const { keyboardAdmin } = await import('../tgcloud/lib/admin/keyboards.js')
const { systemContext } = await import('../tgcloud/lib/bot.js')
let kbOk = null
try { const sc = await systemContext(); sc.adminRow = { rule: 'administrator' }; kbOk = keyboardAdmin(sc).includes(MONITOR_BTN) } catch { kbOk = null } // without an export there are no texts: the keyboard cannot be built here
if (kbOk !== null) check('the admin keyboard has the monitoring button', kbOk)
// ---------- node quality numbers of the Iran report: kept for the view, never an alarm by themselves
rep = { received: T() - 5, report: { problems: [], load: '2.4', stats: [{ name: 'nl-reverse', state: 'online', ip: '1.2.3.4', loss: 0, rtt: 109, up7d: 99.9, mbps: 41.5 }, { name: 'usa<b>', state: 'online', loss: 25, rtt: 166, up7d: 99.9, mbps: null }, { name: 'sto', state: 'offline', loss: null, rtt: null, up7d: 67.3, mbps: 0 }] } }
sent.length = 0
await irun()
const q = JSON.parse(await kvGet('custmon:iran_stats'))
check('quality numbers are stored (names cleaned), and are not an alarm', q.nodes.length === 3 && q.nodes[1].name === 'usab' && q.load === '2.4' && !sent.some((x) => x.startsWith('🚨')), JSON.stringify(q).slice(0, 200))
calls.length = 0
for (const r of adminMonitorRoutes) if (await r({ adminRow: { rule: 'administrator' }, from_id: '7001', text: '/monitor', datain: '' })) break
const qv = String(calls.find(([m]) => /sendmessage/i.test(m))?.[1]?.text ?? '')
check('/monitor shows every node with delay, loss, 7-day uptime and traffic, marked by quality', /کیفیت نودها/.test(qv) && /🟢 <code>nl-reverse<\/code> 109ms · افت 0%/.test(qv) && /41\.5Mb\/s/.test(qv) && /🟡 <code>usab<\/code>/.test(qv) && /🔴 <code>sto<\/code> خاموش/.test(qv), qv.slice(-420))
// ---------- the hourly real test of every config: shown with speed, «does not connect» in red
rep = { received: T() - 5, report: { problems: [{ key: 'cfg_divine.example:51140', text: 'کانفیگ «☁️ هلند» از ایران وصل نمی‌شود (تست واقعی)' }], stats: [], speed_at: T() - 600, speed: [{ name: '🇩🇪 تونل آلمان', kind: 'xhttp/reality', ok: true, ms: 689, mbps: 19.9 }, { name: '🇵🇱 تونل <لهستان>', kind: 'xhttp/reality', ok: true, ms: 603, mbps: 3 }, { name: '☁️ هلند', kind: 'tcp/reality', ok: false, ms: null, mbps: null }] } }
sent.length = 0
await irun()
check('a config that does not connect in the real test is an alarm', sent.length === 1 && /☁️ هلند/.test(sent[0]) && /تست واقعی/.test(sent[0]), JSON.stringify(sent))
calls.length = 0
for (const r of adminMonitorRoutes) if (await r({ adminRow: { rule: 'administrator' }, from_id: '7001', text: '/monitor', datain: '' })) break
const sv = String(calls.find(([m]) => /sendmessage/i.test(m))?.[1]?.text ?? '')
check('/monitor lists the real test: speed and delay, slow in yellow, dead in red, HTML-safe', /تست واقعی کانفیگ‌ها/.test(sv) && /🟢 🇩🇪 تونل آلمان: 19\.9 مگابیت · 689ms/.test(sv) && /🟡 🇵🇱 تونل &lt;لهستان&gt;: 3 مگابیت/.test(sv) && /🔴 ☁️ هلند: وصل نمی‌شود/.test(sv), sv.slice(-500))
process.exit(fails ? 1 : 0)

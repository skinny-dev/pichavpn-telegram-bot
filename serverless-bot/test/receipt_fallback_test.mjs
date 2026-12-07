// A receipt photo sent without pressing «I paid, send the receipt» first is taken as the receipt of the customer's open Variza / card order
// (it used to get «invalid command»), and the gateway health check sees a Variza seller account that is switched off.
//   node --no-warnings --import ./register.mjs receipt_fallback_test.mjs <export dir (may be empty)>
import { seed } from './seed.mjs'
import { db, calls, replies } from 'sdk'
import { sql } from 'sdk/db'
let fails = 0
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' ' + extra}`); if (!ok) fails++ }
await seed(process.argv[2])
// the few rows this test needs, so it also runs on an empty export
const T = { 'users.Balance.alreadyConfirmed': 'ALREADY_CONFIRMED', 'users.Balance.varizaReceiptWaiting': 'ALREADY_WAITING', 'users.Balance.sendReceipt': 'RECEIPT_SENT',
  'users.Balance.receiptSentRenew': 'RECEIPT_SENT', 'users.Balance.onlyOneImage': 'ONE_IMAGE', 'users.Balance.varizaReceiptEarlyNote': 'EARLY', 'users.infoFetchErrorRestart': 'RESTART',
  'Admin.reportgroup.newPaymentBalance2': 'NEW %s %s %s %s %s %s %s' }
for (const [k, v] of Object.entries(T)) await db.run(sql`INSERT OR REPLACE INTO texts (key, value) VALUES (${k}, ${v})`)
if (!(await db.get(sql`SELECT id_admin FROM admin WHERE rule = 'administrator'`))) await db.run(sql`INSERT INTO admin (id_admin, rule) VALUES ('9001', 'administrator')`)
if (!(await db.get(sql`SELECT id FROM user WHERE id = '7001'`))) await db.run(sql`INSERT INTO user (id, step, Balance, agent, User_Status) VALUES ('7001', 'home', 0, 'f', 'Active')`)
const { systemContext, tehranDate } = await import('../tgcloud/lib/bot.js')
const { payRoutes } = await import('../tgcloud/lib/routes/pay.js')
const c = await systemContext()
const run = async () => { for (const r of payRoutes) if (await r(c)) return true; return false }
const admins = (await db.all(sql`SELECT id_admin FROM admin WHERE rule = 'administrator'`)).map((r) => String(r.id_admin))
replies.sendmessage = (p) => ({ message_id: 1, chat: { id: Number(p.chat_id) }, date: 0 })
replies.sendphoto = (p) => ({ message_id: 2, chat: { id: Number(p.chat_id) }, date: 0 })
const setup = async (id, { status = 'Unpaid', method = 'variza', when = tehranDate(), step = 'home', photo = true } = {}) => {
  await db.run(sql`DELETE FROM Payment_report WHERE id_user = '7001'`)
  if (id) await db.run(sql`INSERT INTO Payment_report (id_user, id_order, time, price, Payment_Method, payment_Status, id_invoice) VALUES ('7001', ${id}, ${when}, '100000', ${method}, ${status}, 'none')`)
  await db.run(sql`UPDATE user SET step = ${step}, Processing_value = '' WHERE id = '7001'`)
  c.user = await db.get(sql`SELECT * FROM user WHERE id = '7001'`); c.from_id = '7001'; c.first_name = 'A'; c.username = 'x'; c.isAdmin = false
  c.photo = photo; c.photoid = 'PHOTO'; c.caption = 'رسید'; c.update = { message: {} }; c.datain = ''; c.text = photo ? 'رسید' : 'سلام'
  calls.length = 0
}
const st = async (id) => (await db.get(sql`SELECT payment_Status AS s FROM Payment_report WHERE id_order = ${id}`))?.s
const toAdmins = () => calls.filter(([m, p]) => /sendphoto/i.test(m) && admins.includes(String(p.chat_id)))

await setup('fb1')
check('a photo on the home screen with an open Variza order is handled', await run())
check('it goes to every administrator as a receipt', admins.every((a) => toAdmins().some(([, p]) => String(p.chat_id) === a)), JSON.stringify(calls.map((x) => x[0])))
check('the order is marked waiting', (await st('fb1')) === 'waiting')
check('the customer is back on the home step', (await db.get(sql`SELECT step FROM user WHERE id = '7001'`)).step === 'home')

await setup('fb2', { method: 'cart to cart' })
await run()
check('the same for a card-to-card order', (await st('fb2')) === 'waiting' && toAdmins().length === admins.length)

await setup('fb3', { status: 'waiting' })
await run()
check('a second photo for a receipt already waiting: the customer is told, nothing new to the administrators', toAdmins().length === 0 && calls.some(([m, p]) => /sendmessage/i.test(m) && p.text === 'ALREADY_WAITING'))

await setup('fb4', { status: 'paid' })
await run()
check('an order already paid: the customer is told so', toAdmins().length === 0 && calls.some(([m, p]) => /sendmessage/i.test(m) && p.text === 'ALREADY_CONFIRMED'))

await setup('fb5', { when: '2020/01/01 10:00:00' })
check('an order older than a day is not picked up', !(await run()) && (await st('fb5')) === 'Unpaid')

await setup('fb6', { method: 'tetraminator' })
check('an online-gateway order is not picked up (no receipt for those)', !(await run()) && (await st('fb6')) === 'Unpaid')

await setup(null)
check('no open order: not handled here (as before)', !(await run()))

await setup('fb7', { photo: 0 })
check('text instead of a photo is not touched', !(await run()) && (await st('fb7')) === 'Unpaid')

await setup('fb8', { step: 'support_text' })
check('a photo in another step (support, …) is left to that step', !(await run()) && (await st('fb8')) === 'Unpaid')

// the gateway health check: Variza is reachable but the seller account is switched off
const H = await import('../tgcloud/lib/gatehealth.js')
await db.run(sql`INSERT OR REPLACE INTO PaySetting (NamePay, ValuePay) VALUES ('variza_status', 'onvariza')`)
await db.run(sql`INSERT OR REPLACE INTO PaySetting (NamePay, ValuePay) VALUES ('variza_api_token', 'tok')`)
const sent = []
const probes = (page) => ({ reach: async () => ({ ok: true }), tetra: async () => ({ ok: true }), varizaPage: async () => page })
const off = { ok: false, reason: 'حساب فروشنده در واریزا غیرفعال است' }
await db.run(sql`DELETE FROM kv WHERE key = 'gate:health'`)
await H.gateHealthRun(async (t) => sent.push(t), probes(off)); await H.gateHealthRun(async (t) => sent.push(t), probes(off))
const { gatewayDownSet } = await import('../tgcloud/lib/gatepause.js')
check('a switched-off seller hides Variza after two checks and the administrators are told why', (await gatewayDownSet()).has('variza') && sent.some((t) => /غیرفعال/.test(t)), JSON.stringify(sent))
await H.gateHealthRun(async (t) => sent.push(t), probes({ ok: true }))
check('it comes back when the page takes payments again', !(await gatewayDownSet()).has('variza'))
check('no fresh Variza link: the page check says nothing (fine)', (await H.varizaPage()).ok === true)

// Variza's automatic confirmation has gone quiet (the phone app that reads the bank SMS is off)
const { varizaSilent } = await import('../tgcloud/lib/cron.js')
const kv = async (k, v) => db.run(sql`INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (${k}, ${v}, 0)`)
const alarms = () => calls.filter(([m, p]) => /sendmessage/i.test(m) && /تأیید خودکار واریزا کار نمی‌کند/.test(String(p.text)))
const nowS = Math.floor(Date.now() / 1000)
const receipt = async (id, agoMin, status = 'waiting') => db.run(sql`INSERT INTO Payment_report (id_user, id_order, time, at_updated, price, Payment_Method, payment_Status, id_invoice) VALUES ('7001', ${id}, ${tehranDate(nowS - agoMin * 60 - 120)}, ${tehranDate(nowS - agoMin * 60)}, '60000', 'variza', ${status}, 'none')`)
await db.run(sql`DELETE FROM Payment_report`); await db.run(sql`DELETE FROM kv WHERE key LIKE 'variza%'`)
await kv('variza:last_webhook', String(nowS - 5 * 3600)); await receipt('vs1', 20); await receipt('vs2', 40, 'paid')
calls.length = 0; await varizaSilent()
check('2 receipts in the last hour and no Variza confirmation since: the administrators are told to check the phone app', alarms().length === admins.length && /برنامهٔ واریزا/.test(String(alarms()[0]?.[1]?.text)), JSON.stringify(calls.map((x) => x[0])))
calls.length = 0; await varizaSilent()
check('not repeated within 3 hours', alarms().length === 0)
await db.run(sql`DELETE FROM kv WHERE key = 'varizasilent:at'`); await kv('variza:last_webhook', String(nowS - 60))
calls.length = 0; await varizaSilent()
check('Variza confirmed something after those receipts: silent', alarms().length === 0)
await kv('variza:last_webhook', String(nowS - 5 * 3600)); await db.run(sql`DELETE FROM Payment_report WHERE id_order = 'vs2'`)
calls.length = 0; await varizaSilent()
check('only one receipt: silent (one customer can be early)', alarms().length === 0)
await kv('variza:last_badsig', String(nowS - 120))
calls.length = 0; await varizaSilent()
check('webhooks with a signature we cannot check: the administrators are told the secret differs', alarms().length === admins.length && /امضای وب‌هوک/.test(String(alarms()[0]?.[1]?.text)))
// the relay marks a good / bad Variza event
const { pullRelay } = await import('../tgcloud/lib/relay.js')
const { hmacSha256Hex } = await import('../tgcloud/lib/hash.js')
await db.run(sql`INSERT OR REPLACE INTO PaySetting (NamePay, ValuePay) VALUES ('variza_webhook_secret', 'sekret')`)
const body = JSON.stringify({ event: 'payment.paid', slug: 'nope', amount: 1000 })
const sig = await hmacSha256Hex('sekret', body)
const events = [{ seq: 10, type: 'variza', body, headers: { 'x-webhook-signature': 'sha256=' + sig } }, { seq: 11, type: 'variza', body, headers: { 'x-webhook-signature': 'sha256=bad' } }]
const http = await import('node:http')
const srv = http.createServer((req, res) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ ok: true, events })) })
await new Promise((r) => srv.listen(0, '127.0.0.1', r))
await kv('config:pay_relay_url', 'http://127.0.0.1:' + srv.address().port); await kv('config:pay_relay_key', 'k'); await kv('relay:epoch', '2'); await kv('relay:after', '0')
await db.run(sql`DELETE FROM kv WHERE key LIKE 'variza:last%'`)
await pullRelay(c, true)
srv.close()
check('a correctly signed Variza event marks the confirmation alive', Number((await db.get(sql`SELECT value FROM kv WHERE key = 'variza:last_webhook'`))?.value) > 0)
check('a badly signed one is remembered as such', Number((await db.get(sql`SELECT value FROM kv WHERE key = 'variza:last_badsig'`))?.value) > 0)

console.log(fails ? `${fails} FAILED` : 'all passed')
process.exit(fails ? 1 : 0)

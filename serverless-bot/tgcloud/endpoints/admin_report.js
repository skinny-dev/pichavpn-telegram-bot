// ONE CLI-only diagnostics endpoint (the platform allows at most 100 modules per app, so the seven small admin_* endpoints live here as «tools»).
//   npx tgcloud run endpoints/admin_report '{"tool":"diag"}'   tools: diag, problems, fees, marketers, partner_prices, partner_rules, sub_links, servers, channel_stats, support_export, activity, payments, tetra
// Each tool is the unchanged endpoint it replaces (admin_diag, admin_servers, admin_channel_stats, admin_support_export, admin_activity, admin_payments, admin_tetra); the Mini App can never call it.
import { EndpointError, fetch } from 'sdk'
import { systemContext } from '../lib/bot.js' // first: bot.js and the routes import each other and only load in this order
import { broadcastTick } from '../lib/broadcast.js'
import { dataUser, panelGet, panelSubLinksFor, panelSubShape, buildSubMapLines } from '../lib/panel.js'
import { all, kvGet, kvSet, one, run, sql } from '../lib/db.js'
import { productName, hasNameTokens } from '../lib/php.js'
import { healthGet } from '../lib/gatehealth.js'
import { paychiBase, paychiCall, paychiKey } from '../lib/paychi.js'
import { USE_SERVICES, catalogGet, rankFor, syncHosts, hostsOfCountry, redact } from '../lib/servers.js'
import { tetraBase, tetraCall, tetraKey, tetraPickLink } from '../lib/tetraminator.js'
import { telegram, emojiUnblock } from '../lib/tg.js'
import { emojiConfig, resetEmojiCache, emojiImport, emojiProbe } from '../lib/emoji.js'
import { loadTexts } from '../lib/texts.js'
import { jdate } from '../lib/fmt.js'
import { gatewayFeePct, gatewayFee } from '../lib/panelapi/stats.js'
import { finSyncLegacy } from '../lib/panelapi/finance/legacy.js'
import { finSetting } from '../lib/panelapi/finance/engine.js'
import { overview as referralOverview } from '../lib/panelapi/referrals.js'
import { tiersGet, minChargeGet, minChargeSet, DEFAULT_MIN_CHARGE, brandSettings, rulesGet, rulesSet, tiersSet } from '../lib/partners.js'
import { route as studioRoute } from '../lib/panelapi/studio.js'
import { promoBuild, promoStart, promoEnd } from '../lib/panelapi/promo.js'
import { promoState } from '../lib/catalog.js'
import { postsGet, postsSet, settingsGet, wantsChannel, wantsBot } from '../lib/studio.js'
import { abortAfter, withTimeout } from '../lib/timer.js'

const TOOLS = {}

TOOLS.diag = (() => {
// Diagnostics from the CLI only (`npx tgcloud run endpoints/admin_diag '{}'`): how fast is the database from here, can this cloud reach
// the VPN panels, what is the cron state. Prints panel HOSTS only (never usernames, passwords or tokens).

async function main(input, ctx) {
  if (ctx && ctx.initData) throw new EndpointError('forbidden', { code: 'FORBIDDEN' })
  const t0 = Date.now()
  const out = { runtime: { URL: typeof URL, URLSearchParams: typeof URLSearchParams, AbortSignal: typeof AbortSignal, setTimeout: typeof setTimeout, TextEncoder: typeof TextEncoder, atob: typeof atob, btoa: typeof btoa, TextDecoder: typeof TextDecoder, crypto: typeof crypto, subtle: typeof crypto === 'object' && crypto ? typeof crypto.subtle : 'n/a', getRandomValues: typeof crypto === 'object' && crypto ? typeof crypto.getRandomValues : 'n/a' }, db_ms: {}, panels: [], cron: {} }
  const q = async (label, f) => { const s = Date.now(); try { await f() ; out.db_ms[label] = Date.now() - s } catch (e) { out.db_ms[label] = 'ERR ' + String(e?.message ?? e).slice(0, 80) } }
  await q('one_query', () => one(sql`SELECT 1 AS x`))
  await q('ten_queries_in_a_row', async () => { for (let i = 0; i < 10; i++) await one(sql`SELECT 1 AS x`) })
  await q('count_user', () => one(sql`SELECT COUNT(*) AS n FROM user`))
  await q('all_products', () => all(sql`SELECT * FROM product`))
  await q('all_texts', () => all(sql`SELECT * FROM texts`))
  let panels = []
  try { panels = await all(sql`SELECT name_panel, status, url_panel, TestAccount, time_usertest, val_usertest FROM marzban_panel`) } catch (e) { out.panels_error = String(e?.message ?? e).slice(0, 80) }
  for (const p of panels) {
    const host = (/^[a-z]+:\/\/([^/\s]+)/i.exec(String(p.url_panel)) || [])[1] ?? '?' // the isolate has no URL class
    const s = Date.now()
    let result
    try {
      const opt = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? { signal: AbortSignal.timeout(8000) } : {}
      const res = await fetch(String(p.url_panel).replace(/\/+$/, '') + '/api/system', { method: 'GET', ...opt })
      result = 'reachable: HTTP ' + res.status // any HTTP answer (even 401/404) means the network path works
    } catch (e) { result = 'NOT reachable: ' + String(e?.message ?? e).slice(0, 80) }
    out.panels.push({ name: p.name_panel, status: p.status, host, result, ms: Date.now() - s, test: { on: p.TestAccount === 'ONTestAccount', hours: Number(p.time_usertest) || 0, mb: Number(p.val_usertest) || 0 } })
  }
  for (const k of ['lock', 'payment_expire', 'tetraminator', 'relay', 'notifications', 'statusday', 'on_hold', 'alert_balance']) {
    try { out.cron[k] = (await kvGet('cron:' + k)) ?? null } catch { out.cron[k] = 'ERR' }
  }
  // payment gateways, as seen from this cloud (no invoice is created; an unknown id only tells whether the call gets through)
  out.gateways = {}
  try {
    const s = Date.now()
    const r = await tetraCall('GET', '/payment/inquiry/diagprobe', null, 12000)
    out.gateways.tetraminator = { key_set: (await tetraKey()) !== '', base: await tetraBase(), http: r.http, error: r.error, ms: Date.now() - s }
  } catch (e) { out.gateways.tetraminator = { threw: String(e?.message ?? e).slice(0, 100) } }
  try {
    // a real (tiny) create: the answer tells exactly why the customer sees «method unavailable» (code/message), if it does. It expires by itself.
    const s = Date.now()
    const r = await paychiCall('POST', '/api/v1/transactions', { amount: 200000, order_id: 'diag' + Date.now().toString(36), description: 'diag', ttl: 300 }, 12000)
    const until = Number((await one(sql`SELECT ValuePay FROM PaySetting WHERE NamePay = 'paychi_pause_until'`))?.ValuePay ?? 0)
    out.gateways.paychi = { key_set: (await paychiKey()) !== '', base: await paychiBase(), http: r.http, ok: r.http === 201, code: r.data?.error?.code ?? null, message: String(r.data?.error?.message ?? '').slice(0, 160) || null, error: r.error || null, paused_for_s: Math.max(0, until - Math.floor(Date.now() / 1000)), ms: Date.now() - s }
  } catch (e) { out.gateways.paychi = { threw: String(e?.message ?? e).slice(0, 100) } }
  try {
    const relay = String((await kvGet('config:pay_relay_url')) || '').replace(/\/+$/, '')
    out.gateways.relay = { set: relay !== '', host: (/^[a-z]+:\/\/([^/\s]+)/i.exec(relay) || [])[1] ?? null }
    if (relay) {
      const s = Date.now()
      try { const res = await fetch(relay + '/pull', { method: 'GET' }); out.gateways.relay.http = res.status } catch (e) { out.gateways.relay.error = String(e?.message ?? e).slice(0, 80) }
      out.gateways.relay.ms = Date.now() - s
    }
  } catch (e) { out.gateways.relay = { threw: String(e?.message ?? e).slice(0, 100) } }
  try { out.mode = await kvGet('config:mode') } catch { out.mode = 'ERR' }
  out.total_ms = Date.now() - t0
  return out
}
  return main
})()

TOOLS.servers = (() => {
// The server catalog from the panels (CLI only):  npx tgcloud run endpoints/admin_servers '{"sync":true}'
// Prints names / country / kind only — never addresses, ports' hosts, keys or user ids.

async function main(input, ctx) {
  if (ctx && ctx.initData) throw new EndpointError('forbidden', { code: 'FORBIDDEN' })
  const synced = input?.sync ? await syncHosts() : null
  const cat = await catalogGet()
  const best = {}
  for (const u of Object.keys(USE_SERVICES)) best[u] = (await rankFor(u)).slice(0, 3).map((x) => `${x.name} ${x.score}`)
  return { synced, servers: cat.map((s) => ({ name: s.name, country: s.country, kind: s.kind, security: s.security })), best }
}
  return main
})()

TOOLS.channel_stats = (() => {
// Channel health numbers from the CLI only (`npx tgcloud run endpoints/admin_channel_stats '{}'`): members of the forced channel(s) against bot users,
// how many bot users came in per period. Counts only — no user ids, names or channel links.

const num = async (q) => Number((await one(q))?.n ?? 0)

async function main(input, ctx) {
  if (ctx && ctx.initData) throw new EndpointError('forbidden', { code: 'FORBIDDEN' })
  const now = Math.floor(Date.now() / 1000)
  const since = (d) => now - d * 86400
  const users = await num(sql`SELECT COUNT(*) AS n FROM user`)
  const joined = await num(sql`SELECT COUNT(*) AS n FROM user WHERE joinchannel = 'active'`)
  const reg = async (d) => num(sql`SELECT COUNT(*) AS n FROM user WHERE CAST(register AS INTEGER) >= ${since(d)}`)
  const buyers = await num(sql`SELECT COUNT(DISTINCT id_user) AS n FROM Payment_report WHERE payment_Status = 'paid'`)
  const chans = (await all(sql`SELECT link FROM channels`)).map((r) => r.link).filter((l) => l && String(l).trim() !== '' && String(l).trim() !== '0')
  const channels = []
  for (const link of chans) {
    const r = await telegram('getChatMemberCount', { chat_id: link }).catch(() => null)
    channels.push({ members: r && r.ok ? r.result : null })
  }
  const members = channels.reduce((a, c) => a + (c.members ?? 0), 0)
  return {
    bot_users: users, joined_forced_channel: joined, ever_paid: buyers,
    new_users: { d7: await reg(7), d30: await reg(30), d90: await reg(90) },
    forced_channels: channels,
    reading: channels.length === 1 && channels[0].members ? { channel_members: channels[0].members, bot_users_in_channel_est: joined, others_est: Math.max(0, channels[0].members - joined) } : null,
  }
}
  return main
})()

TOOLS.support_export = (() => {
// Anonymised support conversations for designing the AI support agent (CLI only):
//   npx tgcloud run endpoints/admin_support_export '{"limit":60}'
// Shows customer text → the answer a human gave, with numbers / links / @names / ids blanked. Nothing identifies a customer.

const clean = (v) => String(v ?? '')
  .replace(/https?:\/\/\S+/gi, '<لینک>')
  .replace(/(vless|vmess|trojan|ss):\/\/\S+/gi, '<کانفیگ>')
  .replace(/@[A-Za-z0-9_]{3,}/g, '@<نام>')
  .replace(/\b09\d{9}\b/g, '<تلفن>')
  .replace(/\b\d{16}\b/g, '<کارت>')
  .replace(/[0-9۰-۹٠-٩]{6,}/g, '<عدد>')
  .replace(/\s+/g, ' ').trim().slice(0, 400)

async function main(input, ctx) {
  if (ctx && ctx.initData) throw new EndpointError('forbidden', { code: 'FORBIDDEN' })
  const limit = Math.min(Math.max(parseInt(input?.limit) || 40, 1), 150)
  const rows = await all(sql`SELECT name_departman AS dept, text, result, status FROM support_message WHERE text IS NOT NULL AND text <> '' ORDER BY id DESC LIMIT ${limit * 3}`)
  const answered = rows.filter((r) => String(r.result ?? '').trim() !== '' && r.result !== '0').slice(0, limit)
  const depts = {}
  for (const r of rows) depts[r.dept] = (depts[r.dept] ?? 0) + 1
  return { scanned: rows.length, answered: answered.length, by_department: depts, samples: answered.map((r) => ({ dept: r.dept, q: clean(r.text), a: clean(r.result) })) }
}
  return main
})()

TOOLS.activity = (() => {
// Is the bot recording? (CLI only)  npx tgcloud run endpoints/admin_activity '{}'
// Counts only — per day for the last 8 days (Tehran): new users, invoices, payment reports by status. No names, ids or amounts of people.

const p2 = (n) => String(n).padStart(2, '0')
const tehranDay = (t) => { const d = new Date((t + 12600) * 1000); return `${d.getUTCFullYear()}/${p2(d.getUTCMonth() + 1)}/${p2(d.getUTCDate())}` }
const tehranStamp = (t) => { const d = new Date((t + 12600) * 1000); return `${tehranDay(t)} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}` }

async function main(input, ctx) {
  if (ctx && ctx.initData) throw new EndpointError('forbidden', { code: 'FORBIDDEN' })
  const now = Math.floor(Date.now() / 1000)
  const days = Array.from({ length: 8 }, (_, i) => tehranDay(now - i * 86400))
  const out = { now_tehran: tehranStamp(now), mode: await kvGet('config:mode'), days: {} }
  for (const d of days) out.days[d] = { users: 0, invoices: 0, payments: {} }
  const since = now - 9 * 86400
  for (const r of await all(sql`SELECT CAST(register AS INTEGER) AS t FROM user WHERE CAST(register AS INTEGER) > ${since}`)) { const k = tehranDay(r.t); if (out.days[k]) out.days[k].users++ }
  for (const r of await all(sql`SELECT CAST(time_sell AS INTEGER) AS t FROM invoice WHERE CAST(time_sell AS INTEGER) > ${since}`)) { const k = tehranDay(r.t); if (out.days[k]) out.days[k].invoices++ }
  for (const r of await all(sql`SELECT substr(time, 1, 10) AS d, payment_Status AS s, COUNT(*) AS n FROM Payment_report WHERE substr(time, 1, 10) >= ${days[days.length - 1]} GROUP BY 1, 2`)) { if (out.days[r.d]) out.days[r.d].payments[r.s || '?'] = r.n }
  const last = async (q) => { const t = Number((await one(q))?.t ?? 0); return t ? tehranStamp(t) : null }
  out.last = {
    user: await last(sql`SELECT MAX(CAST(register AS INTEGER)) AS t FROM user`),
    invoice: await last(sql`SELECT MAX(CAST(time_sell AS INTEGER)) AS t FROM invoice`),
    last_message_from_any_user: await last(sql`SELECT MAX(CAST(last_message_time AS INTEGER)) AS t FROM user`),
  }
  out.cron = {}
  for (const k of ['relay', 'notifications', 'care', 'pulse', 'studio']) { const v = Number(await kvGet('cron:' + k)); out.cron[k] = v ? tehranStamp(v) : null }
  return out
}
  return main
})()

TOOLS.payments = (() => {
// Why is a payment not confirmed / no receipt reaching the administrators? (CLI only)   npx tgcloud run endpoints/admin_payments '{}'
// Read-only. Shows the last payments with their status and age, the relay (last pull, what is waiting in its queue), the cron jobs,
// the gateway health, the settings that decide who gets a receipt. No names, no user ids, no card numbers; order ids are cut to 4 characters.

const now = () => Math.floor(Date.now() / 1000)
// Payment_report.time is 'YYYY/MM/DD HH:MM:SS' in Tehran (or unix seconds)
const tsOf = (s) => { s = String(s ?? ''); if (/^\d{9,}$/.test(s)) return Number(s); const m = /^(\d{4})[/-](\d{2})[/-](\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(s); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000 - 12600 : 0 }
const pay = async (k) => String((await one(sql`SELECT ValuePay FROM PaySetting WHERE NamePay = ${k}`))?.ValuePay ?? '')

async function main(input, ctx) {
  if (ctx && ctx.initData) throw new EndpointError('forbidden', { code: 'FORBIDDEN' })
  const t = now(), out = { now_unix: t, mode: await kvGet('config:mode') }
  const rows = await all(sql`SELECT id_order, time, price, Payment_Method AS m, payment_Status AS s, id_invoice FROM Payment_report ORDER BY id DESC LIMIT 15`)
  out.last_payments = rows.map((r) => ({ order: String(r.id_order ?? '').slice(0, 4) + '…', age_min: Math.round((t - tsOf(r.time)) / 60), method: r.m, status: r.s, toman_k: Math.round(Number(r.price) / 1000), kind: String(r.id_invoice ?? '').split('|')[0].slice(0, 22) }))
  const since = new Date((t - 86400 + 12600) * 1000).toISOString().slice(0, 19).replace('T', ' ').replace(/-/g, '/')
  out.last_24h = (await all(sql`SELECT Payment_Method AS m, payment_Status AS s, COUNT(*) AS n FROM Payment_report WHERE time >= ${since} GROUP BY 1, 2 ORDER BY 1, 2`)).map((r) => `${r.m}/${r.s}=${r.n}`)
  out.waiting_rows = (await all(sql`SELECT id_order, time, Payment_Method AS m, id_invoice FROM Payment_report WHERE payment_Status = 'waiting' ORDER BY id DESC LIMIT 12`)).map((r) => ({ order: String(r.id_order ?? '').slice(0, 4) + '…', age_min: Math.round((t - tsOf(r.time)) / 60), method: r.m, kind: String(r.id_invoice ?? '').split('|')[0].slice(0, 22) }))
  out.stuck_waiting = Number((await one(sql`SELECT COUNT(*) AS n FROM Payment_report WHERE payment_Status = 'waiting'`)).n)
  out.stuck_unpaid_last_6h = (await all(sql`SELECT Payment_Method AS m, time FROM Payment_report WHERE payment_Status = 'Unpaid' ORDER BY id DESC LIMIT 60`)).filter((r) => t - tsOf(r.time) < 6 * 3600).length

  const url = String((await kvGet('config:pay_relay_url')) || '').replace(/\/+$/, ''), key = String((await kvGet('config:pay_relay_key')) || '')
  const after = Number(await kvGet('relay:after')) || 0, lastPull = Number(await kvGet('relay:last_pull')) || 0
  out.relay = { url_set: !!url, key_set: !!key, last_pull_age_s: lastPull ? t - lastPull : null, after, epoch: (await kvGet('relay:epoch')) ?? null, peek_all: !!input?.peek_all }
  if (url && key) {
    try {
      const res = await withTimeout(fetch(`${url}/pull?after=${input?.peek_all ? 0 : after}`, { headers: { 'X-Relay-Key': key, Accept: 'application/json' }, ...abortAfter(10000) }), 10000)
      const d = JSON.parse(await res.text())
      out.relay.peek = { http: res.status, waiting: (d.events || []).filter((e) => input?.peek_all || Number(e.seq) > after).map((e) => ({ seq: e.seq, type: e.type, age_s: e.ts ? t - Number(e.ts) : null })).slice(0, 15) }
    } catch (e) { out.relay.peek = { error: String((e && e.message) || e).slice(0, 80) } }
  }
  const JOBS = ['broadcast', 'tetraminator', 'paychi', 'care', 'pulse', 'servers', 'studio', 'events', 'gatehealth', 'partners', 'notifications', 'configtest', 'payment_expire', 'alert_balance', 'on_hold', 'statusday', 'optimize_order', 'expireagent']
  out.cron = { lock_age_s: Number(await kvGet('cron:lock')) ? t - Number(await kvGet('cron:lock')) : 0, off: (await kvGet('cron:off')) === '1' }
  for (const j of JOBS) { const v = Number(await kvGet('cron:' + j)); out.cron[j] = v ? t - v : null } // seconds since the last run
  out.gate_health = await healthGet()
  out.settings = {
    Cartstatus: await pay('Cartstatus'), smsautoconfirm: await pay('smsautoconfirm'), variza: await pay('variza_status'), paychi: await pay('paychi_status'), tetraminator: await pay('tetraminator_status'),
    cards: Number((await one(sql`SELECT COUNT(*) AS n FROM card_number`)).n), admins: (await all(sql`SELECT rule, COUNT(*) AS n FROM admin GROUP BY rule`)).map((r) => `${r.rule}=${r.n}`),
    report_channel_set: String((await one(sql`SELECT Channel_Report AS v FROM setting LIMIT 1`))?.v ?? '').length > 0,
  }
  return out
}
  return main
})()

TOOLS.tetra = (() => {
// Evidence for Tetraminator's support (CLI only):   npx tgcloud run endpoints/admin_tetra '{}'          the recent orders and what Tetraminator itself says about each
//                                                    npx tgcloud run endpoints/admin_tetra '{"create":true}'   also ONE test invoice (50,000 toman, nobody pays it): shows creation errors
// Read-only apart from that test invoice. No API key, no user ids, no names: only order ids (ours, cut), Tetraminator's own pay_id, amounts, statuses, ages.

const now = () => Math.floor(Date.now() / 1000)
const tsOf = (s) => { s = String(s ?? ''); if (/^\d{9,}$/.test(s)) return Number(s); const m = /^(\d{4})[/-](\d{2})[/-](\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(s); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000 - 12600 : 0 }
const pay = async (k) => String((await one(sql`SELECT ValuePay FROM PaySetting WHERE NamePay = ${k}`))?.ValuePay ?? '')
const host = (u) => (/^[a-z]+:\/\/([^/\s]+)/i.exec(String(u)) || [])[1] ?? ''
const cut = (v, n = 160) => String(v ?? '').replace(/\s+/g, ' ').slice(0, n)

async function main(input, ctx) {
  if (ctx && ctx.initData) throw new EndpointError('forbidden', { code: 'FORBIDDEN' })
  const t = now(), out = { now_unix: t }
  const relay = String((await kvGet('config:pay_relay_url')) || '').replace(/\/+$/, '')
  out.config = { base: await tetraBase(), key_set: (await tetraKey()) !== '', enabled: (await pay('tetraminator_status')) === 'ontetraminator', link_mode: (await pay('tetraminator_link_mode')) || 'gateway', callback_host: host(relay), callback_path: '/tetraminator?order_id=<our order id>' }

  const rows = await all(sql`SELECT id_order, time, price, payment_Status AS s, dec_not_confirmed AS pay_id FROM Payment_report WHERE Payment_Method = 'tetraminator' ORDER BY id DESC LIMIT ${Math.min(Number(input?.limit) || 15, 30)}`)
  out.orders = []
  const tally = {}
  for (const r of rows) {
    const o = { order: String(r.id_order).slice(0, 6), pay_id: String(r.pay_id ?? ''), age_min: Math.round((t - tsOf(r.time)) / 60), ours: r.s, toman: Number(r.price) }
    if (o.pay_id) {
      const q = await tetraCall('GET', '/payment/inquiry/' + encodeURIComponent(o.pay_id), null, 10000)
      const d = q.data || {}
      o.remote = { http: q.http, status: d.status ?? null, payment_status: d.payment_status ?? null, amount: d.amount ?? null, message: cut(d.message, 120) || undefined, error: q.error || undefined }
      const key = `${r.s} → remote ${o.remote.http === 200 ? d.payment_status ?? '?' : 'http ' + o.remote.http}`
      tally[key] = (tally[key] || 0) + 1
      if (o.remote.http === 200 && d.payment_status === 'paid' && r.s !== 'paid') o.NEEDS_CONFIRMATION = true // Tetraminator says paid, we did not credit it
      if (o.remote.http === 200 && d.payment_status === 'paid' && Number(d.amount) !== Number(r.price)) o.amount_differs = { ours: Number(r.price), remote: Number(d.amount) }
    } else o.remote = 'no pay_id (the invoice was never created at Tetraminator)'
    out.orders.push(o)
  }
  out.summary = tally
  out.needs_confirmation = out.orders.filter((o) => o.NEEDS_CONFIRMATION).map((o) => ({ order: o.order, pay_id: o.pay_id, toman: o.toman, age_min: o.age_min }))

  if (input?.create) { // one real invoice, never paid; its callback hits the relay with an order id nobody knows (ignored)
    const id = 'diag' + t.toString(36)
    const cb = relay ? `${relay}/tetraminator?order_id=${id}` : ''
    const r = await tetraCall('POST', '/invoice/create', { price: 50000, callback_url: cb }, 20000)
    const d = r.data || {}
    out.create_test = { http: r.http, status: d.status ?? null, message: cut(d.message), pay_id: d.pay_id ?? null, link_host: host(tetraPickLink(d, 'gateway')), keys_in_answer: Object.keys(d).slice(0, 12), error: r.error || undefined, sent_callback_host: host(cb) }
  }
  out.how_to_read = 'ours/remote: «Unpaid → remote paid» = the customer paid at Tetraminator and we never credited it (NEEDS_CONFIRMATION: confirm by hand, then send these pay_ids to support). «Unpaid → remote pending/expired» = the customer did not pay. «no pay_id» = the invoice could not be created.'
  return out
}
  return main
})()

TOOLS.renewals = (() => {
  // How was this customer's time changed? (their last renewals: the end date before it, the days of the plan, the days they had left)
  const tsOf = (s) => { s = String(s ?? ''); if (/^\d{9,}$/.test(s)) return Number(s); const m = /^(\d{4})[/-](\d{2})[/-](\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(s); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000 - 12600 : 0 }
  async function main(input, ctx) {
    if (ctx && ctx.initData) throw new EndpointError('forbidden', { code: 'FORBIDDEN' })
    const user = String(input?.user ?? '').replace(/\D/g, '')
    if (!user) return { usage: `npx tgcloud run endpoints/admin_report '{"tool":"renewals","user":"<numeric telegram id>"}'` }
    const rows = await all(sql`SELECT username, value, time, price, status FROM service_other WHERE id_user = ${user} AND type = 'extend_user' ORDER BY id DESC LIMIT 6`)
    const method = (await one(sql`SELECT Methodextend FROM marzban_panel WHERE status = 'active' LIMIT 1`))?.Methodextend ?? null
    const t = Math.floor(Date.now() / 1000)
    const out = []
    for (const r of rows) {
      let v = {}; try { v = JSON.parse(r.value) || {} } catch { v = {} }
      const at = tsOf(r.time), old = Number(v.oldtime) || 0
      const row = { when_tehran: String(r.time), service: String(r.username), status: r.status, plan_days: Number(v.Service_time), plan_gb: Number(v.volumebuy), days_left_before: old ? Math.round((old - at) / 86400 * 10) / 10 : null, end_before: old ? new Date((old + 12600) * 1000).toISOString().slice(0, 16).replace('T', ' ') : null, toman_k: Math.round(Number(r.price) / 1000) }
      if (out.length < 3 && old > at) { // what the panel says NOW, and how many days are missing against the end date before the renewal (read-only)
        try {
          const inv = await one(sql`SELECT Service_location FROM invoice WHERE username = ${r.username}`)
          const du = inv ? await dataUser(inv.Service_location, r.username) : null
          const now = Number(du?.expire || 0)
          if (du && du.status !== 'Unsuccessful') { row.end_now = now ? new Date((now + 12600) * 1000).toISOString().slice(0, 16).replace('T', ' ') : 'unlimited'; row.days_left_now = now ? Math.round((now - t) / 86400 * 10) / 10 : null; row.missing_days = now && old > now ? Math.ceil((old - now) / 86400) : 0 }
          else row.end_now = 'panel unreachable: ' + String(du?.msg ?? 'no invoice').slice(0, 60)
        } catch (e) { row.end_now = 'error: ' + String(e?.message ?? e).slice(0, 60) }
      }
      out.push(row)
    }
    return { user_renewals: out, fix: 'if missing_days > 0: Mini App → سفارشات → this service → «زمان اضافه» → days = missing_days (tick «اطلاع به کاربر» if you want him told)', panel_renewal_method: method, how_to_read: 'days_left_before = how many days the customer had left when they renewed; plan_days = what the plan gave. With the reset method the end date becomes now + plan_days (the old days are dropped).' }
  }
  return main
})()

TOOLS.customer = (() => {
  // Everything about one customer's services, in one place (read-only): his services and what they were bought as, every change of time/volume, his recent payments,
  // and what the VPN panel says about his services right now.
  const tsOf = (s) => { s = String(s ?? ''); if (/^\d{9,}$/.test(s)) return Number(s); const m = /^(\d{4})[/-](\d{2})[/-](\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(s); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000 - 12600 : 0 }
  const fmt = (t) => (t ? new Date((t + 12600) * 1000).toISOString().slice(0, 16).replace('T', ' ') : null)
  async function main(input, ctx) {
    if (ctx && ctx.initData) throw new EndpointError('forbidden', { code: 'FORBIDDEN' })
    const user = String(input?.user ?? '').replace(/\D/g, '')
    if (!user) return { usage: `npx tgcloud run endpoints/admin_report '{"tool":"customer","user":"<numeric telegram id>"}'` }
    const t = Math.floor(Date.now() / 1000)
    const u = await one(sql`SELECT id, username, agent, Balance, register, limit_usertest FROM user WHERE id = ${user}`)
    const invs = await all(sql`SELECT username, name_product, Service_time, Volume, price_product, time_sell, Status, Service_location, note FROM invoice WHERE id_user = ${user} ORDER BY CAST(time_sell AS INTEGER) DESC LIMIT 8`)
    const other = await all(sql`SELECT username, type, value, time, price, status FROM service_other WHERE id_user = ${user} ORDER BY id DESC LIMIT 10`)
    const pays = await all(sql`SELECT time, price, Payment_Method AS m, payment_Status AS s, id_invoice FROM Payment_report WHERE id_user = ${user} ORDER BY id DESC LIMIT 8`)
    const out = { found: !!u, user: u ? { agent: u.agent, balance: Number(u.Balance), registered: fmt(Number(u.register)), tests_used: u.limit_usertest } : null }
    out.services = []
    for (const i of invs) {
      const row = { service: i.username, product: i.name_product, plan_days: Number(i.Service_time), plan_gb: Number(i.Volume), bought: fmt(Number(i.time_sell)), toman_k: Math.round(Number(i.price_product) / 1000), status: i.Status, panel: i.Service_location }
      if (out.services.length < 3 && !/تست/.test(String(i.name_product))) {
        try {
          const du = await dataUser(i.Service_location, i.username)
          if (du && du.status !== 'Unsuccessful') { const ex = Number(du.expire || 0); row.panel_now = { end: ex ? fmt(ex) : 'unlimited', days_left: ex ? Math.round((ex - t) / 86400 * 10) / 10 : null, status: du.status, used_gb: Math.round(Number(du.used_traffic || 0) / 1073741824 * 10) / 10, limit_gb: Math.round(Number(du.data_limit || 0) / 1073741824 * 10) / 10 } }
          else row.panel_now = 'unreachable: ' + String(du?.msg ?? '').slice(0, 60)
        } catch (e) { row.panel_now = 'error: ' + String(e?.message ?? e).slice(0, 60) }
      }
      out.services.push(row)
    }
    out.changes = other.map((r) => { let v = {}; try { v = JSON.parse(r.value) || {} } catch { v = {} } return { when: String(r.time), type: r.type, service: r.username, status: r.status, toman_k: Math.round(Number(r.price) / 1000), days: v.Service_time ?? v.time_value ?? v.time ?? undefined, gb: v.volumebuy ?? v.volume ?? undefined, end_before: v.oldtime ? fmt(Number(v.oldtime)) : v.expire_old ? fmt(Number(v.expire_old)) : undefined } })
    out.payments = pays.map((r) => ({ when: String(r.time), method: r.m, status: r.s, toman_k: Math.round(Number(r.price) / 1000), kind: String(r.id_invoice ?? '').split('|')[0].slice(0, 22) }))
    out.how_to_read = 'services = what he bought (plan_days is what the PRODUCT gave); panel_now = the real end date at the VPN panel; changes = renewals / extra time / extra volume; payments = what he paid.'
    return out
  }
  return main
})()

TOOLS.partner_ready = (() => {
  // Can a new partner (agent) really work today? Read-only checklist: the partner price list, the request button, bulk buying, the number of partners, the tiers.
  async function main(input, ctx) {
    if (ctx && ctx.initData) throw new EndpointError('forbidden', { code: 'FORBIDDEN' })
    const out = { checks: [] }
    const add = (name, ok, detail) => out.checks.push({ ok: ok === null ? 'check' : ok ? 'OK' : 'MISSING', name, detail })
    const byAgent = await all(sql`SELECT agent, COUNT(*) AS n FROM product GROUP BY agent`)
    const count = (a) => Number(byAgent.find((r) => String(r.agent) === a)?.n ?? 0)
    out.products_by_agent = Object.fromEntries(byAgent.map((r) => [String(r.agent) || '(empty)', Number(r.n)]))
    add('a PARTNER price list exists (products with agent «n»)', count('n') > 0, `${count('n')} plans for partners, ${count('f')} for customers` + (count('n') === 0 ? ' — a partner would see NO plans to buy' : ''))
    add('an ADVANCED partner (n2, credit) price list exists, or n2 is not offered', count('n2') > 0 ? true : null, `${count('n2')} plans for n2`)
    const set = (await one(sql`SELECT bulkbuy, agentreqprice, keyboardmain FROM setting LIMIT 1`)) || {}
    let btn = false; try { const k = JSON.parse(set.keyboardmain).keyboard; for (const row of Array.isArray(k) ? k : Object.values(k || {})) for (const b of Array.isArray(row) ? row : Object.values(row || {})) if (b && b.text === 'text_requestagent') btn = true } catch { /* keep false */ }
    add('the «درخواست نمایندگی» button is on the customer keyboard', btn, btn ? 'visible' : 'key text_requestagent not found in keyboardmain')
    add('bulk purchase is enabled', set.bulkbuy !== 'offbulk', String(set.bulkbuy ?? ''))
    add('the request fee is set (0 = free request)', true, String(set.agentreqprice ?? '0') + ' toman (refunded on reject)')
    const partners = await all(sql`SELECT agent, COUNT(*) AS n, SUM(CASE WHEN expire IS NOT NULL AND expire != '' AND expire != '0' THEN 1 ELSE 0 END) AS with_expiry FROM user WHERE agent IN ('n', 'n2') GROUP BY agent`)
    out.partners = Object.fromEntries(partners.map((r) => [r.agent, { count: Number(r.n), with_expiry: Number(r.with_expiry) }]))
    const reqs = await all(sql`SELECT status, COUNT(*) AS n FROM Requestagent GROUP BY status`)
    out.requests = Object.fromEntries(reqs.map((r) => [r.status, Number(r.n)]))
    add('there is no request stuck waiting', Number(out.requests.waiting ?? 0) === 0, `${out.requests.waiting ?? 0} waiting`)
    // the partner price against the customer price of the same plan (margin check against the infrastructure cost)
    const cost = Number(await kvGet('events:cost_gb')) || 1877
    const rows = await all(sql`SELECT p.name_product AS name, CAST(p.Volume_constraint AS REAL) AS gb, CAST(p.price_product AS INTEGER) AS partner, CAST(f.price_product AS INTEGER) AS retail FROM product p LEFT JOIN product f ON f.code_product = p.code_product AND f.agent = 'f' AND f.Location = p.Location WHERE p.agent = 'n' ORDER BY gb LIMIT 14`)
    out.partner_prices = rows.map((r) => ({ plan: String(r.name).split(/\s*[—|-]\s*/)[0], gb: r.gb, partner_toman: r.partner, retail_toman: r.retail || null, off_pct: r.retail ? Math.round((1 - r.partner / r.retail) * 100) : null, margin_pct: r.partner > 0 ? Math.round(((r.partner - r.gb * cost) / r.partner) * 100) : null }))
    const low = out.partner_prices.filter((r) => r.margin_pct !== null && r.margin_pct < 25)
    add('no partner plan is sold below a 25% margin', low.length === 0, low.length ? low.map((r) => `${r.plan}: ${r.margin_pct}%`).join(', ') : 'ok')
    const discounted = await one(sql`SELECT COUNT(*) AS n FROM user WHERE agent = 'n' AND CAST(COALESCE(NULLIF(pricediscount, ''), '0') AS REAL) > 0`)
    const advantage = Number(discounted?.n ?? 0) > 0 || out.partner_prices.some((r) => r.off_pct > 0 && r.off_pct >= 8)
    add('a partner pays LESS than a customer (a list below retail, or a tier discount on the partner)', advantage, advantage ? `${discounted?.n ?? 0} partners have a tier discount` : 'partners pay the retail price today: accept requests through the panel (first tier 10%) or set a discount on the Partners page')
    out.tiers_mode = (await kvGet('partners:mode')) === 'live' ? 'live' : 'simulation'
    out.verdict = out.checks.every((c) => c.ok !== 'MISSING') ? 'ready for a first partner' : 'NOT ready: fix the MISSING items first'
    return out
  }
  return main
})()


// product_names: turn the product NAMES into dynamic ones ({volume} / {days} / {price}) so a partner, a discount or a price change shows right everywhere.
//   npx tgcloud run endpoints/admin_report '{"tool":"product_names"}'                 → preview only (nothing written)
//   npx tgcloud run endpoints/admin_report '{"tool":"product_names","apply":true}'    → writes (a backup of every old name is kept)
//   npx tgcloud run endpoints/admin_report '{"tool":"product_names","restore":true}'  → puts the old names back
//   add "trust_price":[ids] to treat the DATABASE price as the truth for names that disagree with it (those ids only)
// A number in a name is replaced ONLY when it equals the product's own data (volume, days, price); a number that disagrees is reported and left alone.
const FA = '۰۱۲۳۴۵۶۷۸۹', AR = '٠١٢٣٤٥٦٧٨٩'
const toLatin = (t) => String(t).replace(/[۰-۹]/g, (d) => FA.indexOf(d)).replace(/[٠-٩]/g, (d) => AR.indexOf(d))
function dynamicNamePlan(p, trustPrice = false) {
  const name = String(p.name_product ?? '')
  if (hasNameTokens(name)) return { new: name, changed: false, note: 'already dynamic', warnings: [] }
  const vol = Number(p.Volume_constraint), days = Number(p.Service_time), price = Number(p.price_product)
  const warnings = [], used = []
  const re = /([0-9۰-۹٠-٩][0-9۰-۹٠-٩,٬]*(?:[.٫][0-9۰-۹٠-٩]+)?)(\s*)(گیگابایت|گیگ|GB|gb|روزه|روز|هزار\s*تومان|تومان|تومن)/gu
  const out = name.replace(re, (m, num, gap, unit) => {
    const fa = /[۰-۹]/.test(num) ? '_fa' : ''
    const v = Number(toLatin(num).replace(/[,٬]/g, '').replace('٫', '.'))
    if (/گیگ|GB|gb/.test(unit)) { if (v === vol && vol > 0) { used.push('volume'); return `{volume${fa}}${gap}${unit}` } warnings.push(`${m.trim()} ≠ حجم محصول (${p.Volume_constraint})`); return m }
    if (/روز/.test(unit)) { if (v === days && days > 0) { used.push('days'); return `{days${fa}}${gap}${unit}` } warnings.push(`${m.trim()} ≠ مدت محصول (${p.Service_time})`); return m }
    const toman = /هزار/.test(unit) ? v * 1000 : v
    if (toman === price || trustPrice) { used.push('price'); return /هزار/.test(unit) ? `{price_k${fa}}${gap}هزار تومان` : `{price${fa}}${gap}${unit}` }
    warnings.push(`${m.trim()} ≠ قیمت محصول (${p.price_product}) — قیمت همکار/تخفیف‌دار نیست`); return m
  })
  return { new: out, changed: out !== name, used, warnings, note: used.length ? '' : 'no number to make dynamic' }
}
TOOLS.product_names = (() => {
  async function main(input, ctx) {
    if (ctx && ctx.initData) throw new EndpointError('forbidden', { code: 'FORBIDDEN' })
    const backup = JSON.parse((await kvGet('product:names_backup')) || '{}') || {}
    const rows = await all(sql`SELECT id, name_product, Volume_constraint, Service_time, price_product, agent, Location, category FROM product ORDER BY agent, CAST(Volume_constraint AS REAL), CAST(Service_time AS REAL)`)
    if (input?.restore) {
      let n = 0
      for (const r of rows) if (backup[r.id] !== undefined && backup[r.id] !== r.name_product) { await run(sql`UPDATE product SET name_product = ${backup[r.id]} WHERE id = ${r.id}`); n++ }
      return { restored: n }
    }
    const trust = input?.trust_price === 'all' ? null : new Set((Array.isArray(input?.trust_price) ? input.trust_price : []).map(String)) // ids whose DATABASE price is the truth when the name disagrees
    const list = rows.map((r) => ({ r, plan: dynamicNamePlan(r, trust === null || trust.has(String(r.id))) }))
    const seen = {}
    for (const { r, plan } of list) { const k = `${r.agent}|${r.Location}|${plan.new}`; seen[k] = (seen[k] || 0) + 1 }
    const show = (name, r, off) => productName(name, r, Math.round(Number(r.price_product) * (1 - off / 100)))
    const items = list.map(({ r, plan }) => ({
      id: r.id, agent: r.agent, panel: r.Location, category: r.category, old: r.name_product, new: plan.new, changed: plan.changed, warnings: plan.warnings, note: plan.note,
      customer_sees: show(plan.new, r, 0), partner_15pct_sees: show(plan.new, r, 15),
      duplicate_template: seen[`${r.agent}|${r.Location}|${plan.new}`] > 1 && !plan.changed ? 'same name as another product (ok: the bot tells them apart by code)' : undefined,
    }))
    const todo = items.filter((i) => i.changed && i.warnings.length === 0)
    const out = { products: items.length, will_change: todo.length, already_dynamic: items.filter((i) => i.note === 'already dynamic').length, with_warnings: items.filter((i) => i.warnings.length).length, no_number: items.filter((i) => i.note === 'no number to make dynamic').length }
    if (input?.apply) {
      let n = 0
      for (const i of todo) {
        if (backup[i.id] === undefined) backup[i.id] = i.old
        const w = await run(sql`UPDATE product SET name_product = ${i.new} WHERE id = ${i.id} AND name_product = ${i.old}`)
        n += Number(w?.rowsAffected ?? 0)
      }
      await kvSet('product:names_backup', JSON.stringify(backup))
      return { ...out, applied: n, note: 'the old names are kept; undo with {"tool":"product_names","restore":true}' }
    }
    return { ...out, preview_only: true, items: items.map((i) => ({ id: i.id, agent: i.agent, old: i.old, new: i.new, customer_sees: i.customer_sees, partner_15pct_sees: i.partner_15pct_sees, warnings: i.warnings.length ? i.warnings : undefined, note: i.note || undefined })) }
  }
  return main
})()

// bf_promo: Black Friday on the EXISTING long plans (the shop's own promotion: the old price struck through, the new one next to it, ended by itself at the deadline).
// Chooses the retail plans (agent f) with a duration of min_days or more (default 90 = 3 months and longer), optionally min_gb; "percent" off (default 30). One promotion runs at a time.
//   npx tgcloud run endpoints/admin_report '{"tool":"bf_promo"}'                                   → preview: every plan, old → new price, and the margin it leaves
//   npx tgcloud run endpoints/admin_report '{"tool":"bf_promo","percent":30,"min_days":90,"apply":true,"hours":72}'
//   npx tgcloud run endpoints/admin_report '{"tool":"bf_promo","end":true}'                        → puts the old prices back at once
TOOLS.bf_promo = async (input, ctx) => {
  if (ctx && ctx.initData) throw new EndpointError('forbidden', { code: 'FORBIDDEN' })
  if (input?.end) { const [restored, skipped] = await promoEnd(); return { restored, left_alone: skipped } }
  const bfCat = String((await kvGet('bf:cat')) || '🖤 بلک‌فرایدی')
  const pct = Math.max(1, Math.min(60, Number(input?.percent) || 30)), minDays = Number(input?.min_days) || 90, minGb = Number(input?.min_gb) || 0, hours = Math.max(1, Math.min(240, Number(input?.hours) || 72))
  const rows = (await all(sql`SELECT id, name_product, price_product, Volume_constraint, Service_time, category, status_product FROM product WHERE agent = 'f' AND category != ${bfCat} AND COALESCE(NULLIF(status_product, ''), 'active') != 'disable'`))
    .filter((r) => parseInt(r.Service_time) >= minDays && parseFloat(r.Volume_constraint) >= minGb)
  // an UNLIMITED plan (volume 0) has no per-GB cost to check the margin against: left out unless include_unlimited is true
  const skippedUnlimited = rows.filter((r) => !(parseFloat(r.Volume_constraint) > 0)).map((r) => ({ id: r.id, name: r.name_product, days: parseInt(r.Service_time), price: Number(r.price_product) }))
  const take = input?.include_unlimited ? rows : rows.filter((r) => parseFloat(r.Volume_constraint) > 0)
  const items = await promoBuild(take.map((r) => r.id), 'percent', pct)
  const cost = Number(await kvGet('events:cost_gb')) || 1877
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]))
  const plans = items.map((it) => {
    const net = it.new_price * (1 - gatewayFee0), gbc = it.old_gb * cost
    if (!(it.old_gb > 0)) return { id: it.id, name: it.name, days: parseInt(byId[it.id].Service_time), gb: 'unlimited', old: it.old_price, new: it.new_price, margin_pct: null, note: 'unlimited: the cost depends on use, check by hand' }
    return { id: it.id, name: it.name, days: parseInt(byId[it.id].Service_time), gb: it.old_gb, old: it.old_price, new: it.new_price, per_gb_new: Math.round(it.new_price / it.old_gb), margin_pct: Math.round(((it.new_price - gbc) / it.new_price) * 100), margin_pct_after_12pct_fee: Math.round(((net - gbc) / net) * 100) }
  }).sort((a, b) => a.days - b.days || (Number(a.gb) || 0) - (Number(b.gb) || 0))
  const thin = plans.filter((p) => p.margin_pct !== null && p.margin_pct_after_12pct_fee < 25).map((p) => `${p.days}d/${p.gb}GB: ${p.margin_pct_after_12pct_fee}%`)
  const running = await promoState()
  const out = { percent: pct, min_days: minDays, plans: plans.length, below_25pct_margin_with_fee: thin, left_out_unlimited: input?.include_unlimited ? undefined : skippedUnlimited, a_promotion_is_running: running ? { title: running.title, ends_at: running.ends_at } : undefined, list: plans }
  if (!input?.apply) return { ...out, preview_only: true, note: 'apply:true starts it (the old prices come back by themselves at the deadline)' }
  if (running) return { ...out, error: 'a promotion is already running; end it first ({"tool":"bf_promo","end":true})' }
  if (!plans.length) return { ...out, error: 'no plan matches (check min_days / min_gb)' }
  const endsAt = Math.floor(Date.now() / 1000) + hours * 3600
  await promoStart(items, 'percent', pct, endsAt, 'بلک‌فرایدی')
  return { ...out, applied: items.length, end_epoch: endsAt, ends_tehran: new Date(endsAt * 1000).toLocaleString('fa-IR-u-ca-persian', { timeZone: 'Asia/Tehran', weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }) }
}
const gatewayFee0 = 0.12

// blackfriday: 6 long, heavy plans (3 and 6 months) for a limited time. They are cloned from an existing retail product (same panel / inbounds / proxies, so a service is created like for any plan)
// in their own category, for agent «f» only (partners do not see them, and their discount does not apply). A cron job (bfend) turns them off at the deadline.
//   npx tgcloud run endpoints/admin_report '{"tool":"blackfriday"}'                          → preview only
//   npx tgcloud run endpoints/admin_report '{"tool":"blackfriday","apply":true,"hours":72}'  → creates them, deadline = now + 72 h (the answer has end_epoch for studio_post.sh)
//   … '{"tool":"blackfriday","end":true}'      → turns them off now (they show «sold out») · '{"tool":"blackfriday","remove":true}' → deletes them
//   options: "end_epoch":<unix> (the same deadline as bf_promo) · "skip":["90:300"] (days:gb plans to leave out) · "locations":["panel name",…] (default: the template's panel) · "template_id": a product id to clone · "category": the category name
const BF_PLANS = [[100, 90, 350000], [200, 90, 660000], [300, 90, 930000], [200, 180, 640000], [400, 180, 1200000], [600, 180, 1680000]]
TOOLS.blackfriday = async (input, ctx) => {
  if (ctx && ctx.initData) throw new EndpointError('forbidden', { code: 'FORBIDDEN' })
  const category = String(input?.category || (await kvGet('bf:cat')) || '🖤 بلک‌فرایدی')
  const endNow = Number((await kvGet('bf:end')) || 0)
  if (input?.end) { const w = await run(sql`UPDATE product SET status_product = 'disable' WHERE category = ${category}`); await kvSet('bf:end', '0'); return { turned_off: Number(w?.rowsAffected ?? 0), category } }
  if (input?.remove) { const w = await run(sql`DELETE FROM product WHERE category = ${category}`); await run(sql`DELETE FROM category WHERE remark = ${category}`); await kvSet('bf:end', '0'); await kvSet('bf:cat', ''); return { deleted: Number(w?.rowsAffected ?? 0), category } }
  const tpl = input?.template_id
    ? await one(sql`SELECT * FROM product WHERE id = ${Number(input.template_id)}`)
    : await one(sql`SELECT * FROM product WHERE agent = 'f' AND category != ${category} AND COALESCE(NULLIF(status_product, ''), 'active') != 'disable' ORDER BY CAST(Volume_constraint AS REAL) DESC, id DESC LIMIT 1`)
  if (!tpl) return { error: 'no retail product to clone from; pass template_id' }
  const locations = Array.isArray(input?.locations) && input.locations.length ? input.locations.map(String) : [String(tpl.Location)]
  const hours = Math.max(1, Math.min(240, Number(input?.hours) || 72))
  const items = []
  const skip = new Set((Array.isArray(input?.skip) ? input.skip : []).map(String)) // "days:gb", e.g. "90:300"
  locations.forEach((loc, li) => BF_PLANS.forEach(([gb, days, price], i) => skip.has(`${days}:${gb}`) || items.push({ code: `bf${days}_${gb}${locations.length > 1 ? '_' + (li + 1) : ''}`, loc, gb, days, price, order: i + 1 })))
  const have = new Set((await all(sql`SELECT code_product FROM product WHERE category = ${category}`)).map((r) => String(r.code_product)))
  const todo = items.filter((x) => !have.has(x.code))
  const endAt = Number(input?.end_epoch) > Date.now() / 1000 ? Math.floor(Number(input.end_epoch)) : Math.floor(Date.now() / 1000) + hours * 3600 // end_epoch: the same deadline as another campaign (bf_promo prints it)
  const out = { category, template: { id: tpl.id, name: tpl.name_product, panel: tpl.Location, inbounds: tpl.inbounds ? 'copied' : 'none', proxies: tpl.proxies ? 'copied' : 'none' }, locations, hours, plans: items.map((x) => `${x.days} روز / ${x.gb} گیگ / ${x.price}`), already_there: items.length - todo.length, partners_see_them: 'no (agent f only)', running_until_epoch: endNow || undefined }
  if (!input?.apply) return { ...out, preview_only: true, note: 'apply:true creates them; the deadline is now + hours' }
  for (const x of todo) {
    await run(sql`INSERT INTO product (code_product, name_product, price_product, Volume_constraint, Location, Service_time, agent, note, data_limit_reset, one_buy_status, inbounds, proxies, category, hide_panel, status_product, sort_order)
      VALUES (${x.code}, ${'🖤 {volume} گیگ، {days} روزه — {price} تومان'}, ${String(x.price)}, ${String(x.gb)}, ${x.loc}, ${String(x.days)}, 'f', ${'بلک‌فرایدی'}, ${tpl.data_limit_reset ?? 'no_reset'}, '0', ${tpl.inbounds ?? null}, ${tpl.proxies ?? null}, ${category}, '{}', 'active', ${x.order})`)
  }
  await run(sql`UPDATE product SET status_product = 'active' WHERE category = ${category}`)
  // the shop lists only categories that have a row in the category table (the remark = the name): without it the plans exist but no button leads to them
  if (!(await one(sql`SELECT id FROM category WHERE remark = ${category}`))) {
    const lo = await one(sql`SELECT MIN(CAST(sort_order AS INTEGER)) AS m FROM category WHERE CAST(sort_order AS INTEGER) > 0`)
    await run(sql`INSERT INTO category (remark, sort_order, status) VALUES (${category}, ${Number(lo?.m) || 1}, 'active')`)
  }
  await kvSet('bf:end', String(endAt)); await kvSet('bf:cat', category)
  return { ...out, applied: todo.length, end_epoch: endAt, ends_tehran: new Date(endAt * 1000).toLocaleString('fa-IR-u-ca-persian', { timeZone: 'Asia/Tehran', weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }), note: 'turned off by itself at the deadline (cron bfend); earlier: {"tool":"blackfriday","end":true}' }
}

// help_articles: the bot's «آموزش» (help) articles, rewritten around HAPP / V2raytun / Streisand, the bot's features and how to use subscriptions and v2ray configs.
//   npx tgcloud run endpoints/admin_report '{"tool":"help_articles"}'                 → preview only (nothing written)
//   npx tgcloud run endpoints/admin_report '{"tool":"help_articles","apply":true}'    → replaces ALL help rows (the old rows are kept in kv help:backup)
//   npx tgcloud run endpoints/admin_report '{"tool":"help_articles","restore":true}'  → puts the old rows back
const SUP = '@pichanet_support'
const APPS = '<blockquote>🟢 <b>HAPP</b>: اندروید، آیفون، ویندوز، مک\n🟢 <b>V2raytun</b>: اندروید، ویندوز، مک\n🟢 <b>Streisand</b>: آیفون</blockquote>'
const HELP_ARTICLES = [
  ['شروع سریع', '۱) خرید اشتراک', `🛒 <b>خرید اشتراک در ۳ مرحله</b>\n\n۱. از منوی پایین «خرید اشتراک» رو بزن.\n۲. دسته‌بندی (سرور و پلن) رو انتخاب کن.\n۳. پرداخت رو انجام بده؛ بعد از تأیید، لینک اشتراک و کانفیگ برات ارسال میشه.\n\nاگه موجودی کیف پولت کافیه، خرید همون لحظه انجام میشه.\n\n💡 بعد از خرید، برای اتصال بخش «نصب و اتصال» رو بخون.`],
  ['شروع سریع', '۲) شارژ کیف پول', `💳 <b>شارژ کیف پول</b>\n\nاز «کیف پول + شارژ» مبلغ رو وارد کن و روش پرداخت رو انتخاب کن (درگاه آنلاین یا کارت‌به‌کارت، هر کدوم فعال باشه).\n\nدر درگاه آنلاین، بعد از پرداخت موجودی خودکار شارژ میشه. در کارت‌به‌کارت، بعد از واریز دکمه «ارسال رسید» رو بزن و عکس رسید رو بفرست؛ بعد از تأیید، شارژ میشه.\n\nبا موجودی کیف پول، خرید و تمدید فوری انجام میشه و لازم نیست هر بار پرداخت کنی.`],
  ['نصب و اتصال', 'کدوم برنامه رو نصب کنم؟', `📱 <b>برنامه‌های پیشنهادی ما</b>\n\n${APPS}\n\nهمه‌شون رایگان‌اند و لینک اشتراک رو مستقیم می‌گیرن. اگه با یکی مشکل داشتی، یکی دیگه رو امتحان کن؛ گاهی یه برنامه روی یه گوشی یا اینترنت بهتر کار می‌کنه.\n\nاسم برنامه رو در گوگل‌پلی، اپ‌استور یا مارکت‌های معتبر جستجو کن و فقط از همون‌جا نصب کن.\n\nمراحل اتصال هر دستگاه رو از دکمه‌های همین بخش ببین.`],
  ['نصب و اتصال', 'اندروید', `🤖 <b>اتصال در اندروید</b>\n\n۱. برنامه <b>HAPP</b> یا <b>V2raytun</b> رو نصب کن.\n۲. در ربات از «سرویس‌های من» سرویست رو باز کن و <b>لینک اشتراک</b> رو کپی کن.\n۳. برنامه رو باز کن و گزینه افزودن اشتراک (علامت + یا «Import from clipboard / وارد کردن از کلیپ‌بورد») رو بزن.\n۴. بعد از اضافه شدن، لیست سرورها میاد. یکی رو انتخاب کن (اگه مطمئن نیستی، «تست پینگ» رو بزن و سروری که عدد کمتر داره رو انتخاب کن).\n۵. دکمه اتصال رو بزن و اجازه افزودن VPN رو بده.\n\n💡 ساده‌تر: توی ربات دکمه QR یا لینک رو بزن و مستقیم داخل برنامه بازش کن.`],
  ['نصب و اتصال', 'آیفون (iOS)', `🍎 <b>اتصال در آیفون</b>\n\n۱. برنامه <b>Streisand</b> یا <b>HAPP</b> رو از اپ‌استور نصب کن.\n۲. در ربات از «سرویس‌های من» لینک اشتراک رو کپی کن.\n۳. در برنامه گزینه افزودن اشتراک / وارد کردن از کلیپ‌بورد رو بزن.\n۴. یکی از سرورها رو انتخاب کن و اتصال رو روشن کن.\n۵. وقتی iOS پرسید، اجازه افزودن پیکربندی VPN رو بده.\n\nاگه اپ‌استور برنامه رو در کشور تو نشون نمیده، با پشتیبانی تماس بگیر: ${SUP}`],
  ['نصب و اتصال', 'ویندوز و مک', `💻 <b>اتصال در ویندوز و مک</b>\n\n۱. برنامه <b>HAPP</b> یا <b>V2raytun</b> رو برای سیستمت نصب کن.\n۲. لینک اشتراک رو از ربات کپی کن.\n۳. در برنامه گزینه افزودن اشتراک (Add subscription / از کلیپ‌بورد) رو بزن.\n۴. یه سرور رو انتخاب کن و اتصال رو روشن کن.\n\nاگه می‌خوای همه برنامه‌ها از VPN رد بشن، حالت <b>TUN</b> رو در تنظیمات برنامه روشن کن (ممکنه اجازه مدیر سیستم بخواد).`],
  ['کار با اشتراک و کانفیگ', 'لینک اشتراک چیه؟', `🔗 <b>لینک اشتراک (Subscription)</b>\n\nبه‌جای یه کانفیگ تکی، <b>یک لینک</b> میگیری که همه سرورها و تانل‌های سرویست داخلشه.\n\n✅ فقط یک‌بار اضافه می‌کنی و همه سرورها میان\n✅ وقتی سرور یا کانفیگ تغییر کنه، با «به‌روزرسانی اشتراک» خودش جدید میشه و لازم نیست دوباره چیزی بفرستیم\n✅ حجم و زمان باقی‌مونده رو داخل برنامه می‌بینی\n\n🔒 این لینک مثل رمز سرویس توئه؛ جلوی دیگران نذارش.`],
  ['کار با اشتراک و کانفیگ', 'به‌روزرسانی اشتراک', `🔄 <b>به‌روزرسانی اشتراک</b>\n\nوقتی سرور جدید اضافه میشه یا کانفیگی عوض میشه، باید اشتراک رو آپدیت کنی.\n\n• در HAPP / V2raytun: روی اشتراک بزن و دکمه به‌روزرسانی (آیکون چرخشی) رو بزن.\n• در Streisand: روی اشتراک نگه دار یا دکمه Update رو بزن.\n\nبهتره به‌روزرسانی خودکار برنامه رو هم روشن بذاری. اگه بعد از آپدیت هنوز سرور جدید نیومد، اینترنتت رو عوض کن (وای‌فای ↔ همراه) و دوباره بزن.`],
  ['کار با اشتراک و کانفیگ', 'سرور مستقیم یا تانل؟', `🧭 <b>مستقیم یا تانل؟</b>\n\n• <b>مستقیم</b>: اتصال ساده‌تر و معمولاً سریع‌تر؛ اولین انتخاب.\n• <b>تانل</b>: مسیر عبور از داخل ایران؛ وقتی مستقیم قطع یا کنده یا فیلتره، امتحانش کن.\n\nکافیه هر دو رو از لیست سرورهای برنامه امتحان کنی. روی هر سرور دکمه <b>تست پینگ</b> رو بزن و به سروری وصل شو که عدد کمتر و پایدار میده.\n\nاگه یه اپراتور با مستقیم خوب کار نمی‌کنه، معمولاً تانل جواب میده، و برعکس.`],
  ['کار با اشتراک و کانفیگ', 'کانفیگ دستی و QR', `⌨️ <b>کانفیگ دستی و QR</b>\n\nاگه لینک اشتراک اضافه نشد، می‌تونی کانفیگ تکی یا QR رو استفاده کنی:\n\n۱. در ربات از «سرویس‌های من» ← سرویس ← دکمه کانفیگ یا QR.\n۲. کانفیگ رو کپی کن و در برنامه «Import from clipboard» بزن؛ یا برنامه رو باز کن و QR رو اسکن کن.\n\nتوجه: کانفیگ تکی به‌روزرسانی خودکار نداره؛ اگه سرور عوض شد باید دوباره بگیری. لینک اشتراک بهتره.`],
  ['مدیریت سرویس', 'سرویس‌های من', `📋 <b>سرویس‌های من</b>\n\nاز منوی پایین «سرویس‌های من» رو بزن. اینجا می‌بینی:\n• حجم مصرف‌شده و باقی‌مونده\n• زمان باقی‌مونده تا پایان\n• لینک اشتراک و کانفیگ‌ها و QR\n• دکمه تمدید\n\nاگه چند سرویس داری، هر کدوم جدا نمایش داده میشه.`],
  ['مدیریت سرویس', 'تمدید سرویس', `🔄 <b>تمدید سرویس</b>\n\n۱. از منوی پایین «تمدید سرویس» رو بزن.\n۲. سرویسی که میخوای تمدید بشه رو انتخاب کن.\n۳. پلن تمدید رو انتخاب و پرداخت کن (کیف پول یا درگاه).\n\nتمدید روی <b>همون لینک قبلی</b> انجام میشه و نیازی به نصب یا افزودن دوباره نیست؛ فقط در برنامه یک‌بار «به‌روزرسانی اشتراک» رو بزن.`],
  ['همکاری و دعوت', 'دعوت دوستان', `🎁 <b>دعوت دوستان</b>\n\nاز بخش دعوت (زیرمجموعه‌گیری) لینک اختصاصی خودت رو بگیر و برای دوستانت بفرست. وقتی با لینکت وارد ربات بشن و خرید کنن، پاداشش به کیف پولت اضافه میشه.\n\nجزئیات پاداش و تعداد دعوت‌ها همون‌جا نمایش داده میشه.`],
  ['همکاری و دعوت', 'همکاری در فروش (نمایندگی)', `🤝 <b>همکاری در فروش</b>\n\nاگه میخوای خودت مشتری بیاری و بفروشی، میشه همکار ما بشی:\n\n• قیمت همکاری با تخفیف روی همه پلن‌ها (تخفیف از ۱۰٪ شروع میشه و با فروش بیشتر بالاتر میره)\n• لینک اختصاصی و گزارش مشتری‌ها و فروش\n• پشتیبانی اولویت‌دار\n• اکانت تست برای مشتری‌هات\n• اسم کانفیگ‌ها با برند خودت\n\nاز منو «درخواست نمایندگی» رو بزن و فرم کوتاه رو پر کن؛ ما بررسی می‌کنیم و جواب میدیم.`],
  ['رفع مشکل', 'وصل نمیشه یا کنده', `🛠 <b>اگه وصل نمیشه یا سرعت پایینه</b>\n\n۱. اشتراک رو «به‌روزرسانی» کن.\n۲. یه سرور یا <b>تانل</b> دیگه رو امتحان کن و پینگ رو چک کن.\n۳. برنامه رو عوض کن: HAPP ↔ V2raytun ↔ Streisand.\n۴. بین وای‌فای و اینترنت همراه جابه‌جا شو.\n۵. ساعت و تاریخ گوشی روی «خودکار» باشه.\n۶. برنامه رو کامل ببند و دوباره باز کن.\n\nاگه حل نشد، با اسم اپراتور و عکس صفحه برنامه به پشتیبانی پیام بده: ${SUP}`],
  ['رفع مشکل', 'لینک اشتراک اضافه نمیشه', `⚠️ <b>لینک اشتراک اضافه نمیشه یا «بارگذاری» نمیشه</b>\n\n۱. چند دقیقه صبر کن و دوباره لینک رو اضافه کن.\n۲. لینک رو کامل و بدون فاصله کپی کن (انتهاش ناقص نباشه).\n۳. اینترنت رو عوض کن (وای‌فای ↔ همراه) و دوباره امتحان کن.\n۴. برنامه رو عوض کن (HAPP، V2raytun یا Streisand).\n۵. اگه باز نشد، «کانفیگ دستی و QR» رو امتحان کن، یا از پشتیبانی بخواه کانفیگ رو مستقیم بفرسته: ${SUP}`],
  ['رفع مشکل', 'حجم یا زمان تموم شده', `⏳ <b>حجم یا زمان تموم شده</b>\n\nاز «سرویس‌های من» وضعیت سرویس رو ببین و با دکمه تمدید، همون سرویس رو دوباره فعال کن.\n\nاگه مطمئنی هنوز حجم یا زمان داری ولی وصل نمیشه، اول اشتراک رو به‌روزرسانی کن؛ اگه حل نشد با پشتیبانی در ارتباط باش: ${SUP}`],
]

TOOLS.help_articles = async (input, ctx) => {
  if (ctx && ctx.initData) throw new EndpointError('forbidden', { code: 'FORBIDDEN' })
  const cur = await all(sql`SELECT * FROM help ORDER BY id`)
  if (input?.restore) {
    const old = JSON.parse((await kvGet('help:backup')) || 'null')
    if (!Array.isArray(old)) return { restored: 0, note: 'no backup found' }
    await run(sql`DELETE FROM help`)
    for (const r of old) await run(sql`INSERT INTO help (name_os, Media_os, type_Media_os, category, Description_os) VALUES (${r.name_os}, ${r.Media_os ?? ''}, ${r.type_Media_os ?? ''}, ${r.category}, ${r.Description_os})`)
    return { restored: old.length }
  }
  const bad = HELP_ARTICLES.filter(([, t, b]) => b.length > 3900 || t.length > 60).map(([, t]) => t)
  const out = { current_rows: cur.length, new_rows: HELP_ARTICLES.length, categories: [...new Set(HELP_ARTICLES.map((a) => a[0]))], too_long: bad }
  if (!input?.apply) return { ...out, preview_only: true, titles: HELP_ARTICLES.map(([c, t, b]) => `${c} | ${t} | ${b.length}`) }
  if (bad.length) return { ...out, error: 'some article is too long; nothing written' }
  await kvSet('help:backup', JSON.stringify(cur))
  await run(sql`DELETE FROM help`)
  for (const [c, t, b] of HELP_ARTICLES) await run(sql`INSERT INTO help (name_os, Media_os, type_Media_os, category, Description_os) VALUES (${t}, ${''}, ${''}, ${c}, ${b})`)
  return { ...out, applied: HELP_ARTICLES.length, note: 'the old rows are kept; undo with {"tool":"help_articles","restore":true}' }
}

// emoji: is premium (custom) emoji working everywhere? Config state, the 6-hour block Telegram can leave behind, which emoji used in the bot's texts and catalog have NO premium id yet,
// and (probe) a real test message to the first administrator.
//   npx tgcloud run endpoints/admin_report '{"tool":"emoji"}'                   → the audit
//   npx tgcloud run endpoints/admin_report '{"tool":"emoji","unblock":true}'    → lifts the block (do this once Premium is on)
//   npx tgcloud run endpoints/admin_report '{"tool":"emoji","probe":true}'      → sends a test message with premium emoji to the first administrator
//   npx tgcloud run endpoints/admin_report '{"tool":"emoji","import":"NewsEmoji","buttons":true,"reply":true,"catalog":true}'
//        → reads the pack from Telegram, adds its emoji to the map, turns premium ON (and the button icons / bottom-menu icons / catalog labels you name). More packs: "import":["A","B"]. "on":false turns it off.
TOOLS.emoji = (() => {
  const EMO = /\p{Extended_Pictographic}(?:\uFE0F)?(?:\u200D\p{Extended_Pictographic}\uFE0F?)*/gu
  const norm = (e) => String(e).replace(/\uFE0F/g, '')
  async function main(input, ctx) {
    if (ctx && ctx.initData) throw new EndpointError('forbidden', { code: 'FORBIDDEN' })
    const out0 = {}
    if (input?.import !== undefined || input?.on !== undefined || input?.buttons !== undefined || input?.reply !== undefined || input?.catalog !== undefined) {
      const r = await emojiImport(telegram, { packs: [].concat(input.import ?? []), on: input.on, buttons: input.buttons, reply: input.reply, catalog: input.catalog })
      await emojiUnblock()
      out0.import = r.import
      out0.saved = r.saved
    }
    if (input?.unblock) { await emojiUnblock(); resetEmojiCache() }
    resetEmojiCache()
    const cfg = await emojiConfig()
    const until = Number((await kvGet('custom_emoji_blocked_until')) || 0)
    const out = {
      ...out0,
      config: { enabled: cfg.enabled, mapped_emoji: Object.keys(cfg.map).length, inline_button_icons: cfg.buttons, reply_button_icons: cfg.reply_buttons, catalog_labels: cfg.catalog },
      blocked_by_telegram: until > Date.now() / 1000 ? `YES, for ${Math.round((until - Date.now() / 1000) / 60)} more minutes (Telegram refused custom emoji earlier) — run with "unblock":true` : 'no',
    }
    if (input?.unblock) out.unblocked = true
    if (!cfg.enabled) out.problem = 'premium emoji is OFF in the config (storage:premium_emoji.json: enabled / map)'
    // every text the customer can see: the bot's texts + the catalog
    const seen = new Map(), add = (text, where) => { for (const m of String(text ?? '').match(EMO) ?? []) { const k = norm(m), r = seen.get(k) ?? { n: 0, where }; r.n++; seen.set(k, r) } }
    let strings = 0
    const walk = (v, path) => { if (typeof v === 'string') { strings++; add(v, path) } else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, path ? path + '.' + k : k) }
    walk(await loadTexts(), '')
    for (const [table, cols] of [['product', ['name_product', 'note']], ['category', ['remark']], ['help', ['category', 'Description_os']], ['departman', ['name_departman']], ['affiliates', ['description']]]) {
      try { for (const r of await all(sql.raw(`SELECT ${cols.join(', ')} FROM ${table}`))) for (const c of cols) { strings++; add(r[c], table + '.' + c) } } catch { /* a table that is not there */ }
    }
    const covered = [...seen].filter(([e]) => cfg.map[e] !== undefined), missing = [...seen].filter(([e]) => cfg.map[e] === undefined).sort((a, b) => b[1].n - a[1].n)
    out.texts = { strings_scanned: strings, distinct_emoji: seen.size, with_premium_id: covered.length, without_premium_id: missing.length }
    out.add_these_to_the_map = missing.slice(0, 40).map(([e, r]) => ({ emoji: e, uses: r.n, example: r.where }))
    if (input?.probe) {
      const admin = await one(sql`SELECT id_admin FROM admin WHERE rule = 'administrator' LIMIT 1`)
      out.probe = await emojiProbe(telegram, input.probe_chat ?? admin?.id_admin)
    }
    return out
  }
  return main
})()

// studio: what the Content Studio really holds (posts, mode, channel, running broadcast), and — without the Mini App — import posts and approve them.
//   npx tgcloud run endpoints/admin_report '{"tool":"studio"}'                                   → the state
//   … '{"tool":"studio","import":[…posts…],"startDate":"2026-11-18","time":"09:00"}'           → imports as drafts, one a day (add "toBot":false to skip the bot's users)
//   … add "replace":["id1","id2"] to overwrite those posts when they are still DRAFTS (e.g. a new version of the text)
//   … '{"tool":"studio","import":[…],"startDate":"…","approve":true}'                            → and schedules them (needs a future time; only when live do they go out)
TOOLS.studio = (() => {
  async function main(input, ctx) {
    if (ctx && ctx.initData) throw new EndpointError('forbidden', { code: 'FORBIDDEN' })
    const admin = await one(sql`SELECT id_admin FROM admin WHERE rule = 'administrator' LIMIT 1`)
    const out = {}
    if (Array.isArray(input?.import) && input.import.length) {
      const body = { posts: input.import, ...(Array.isArray(input.replace) ? { replace: input.replace } : {}), ...(input.startDate ? { startDate: input.startDate, time: input.time ?? '09:00' } : {}), ...('toChannel' in input ? { toChannel: input.toChannel } : {}), ...('toBot' in input ? { toBot: input.toBot } : {}) }
      const r = await studioRoute('studio_import', {}, body, admin ?? {})
      out.imported = r.imported
      out.import_note = r.imported === 0 ? 'nothing new: these ids are already in the Studio (look at "posts" below)' : undefined
      if (input.approve && r.imported) out.approved = await studioRoute('studio_approve_all', {}, { ids: r.posts.map((p) => p.id), confirm: true }, admin ?? {})
    }
    if (input?.mode) out.mode_change = await studioRoute('studio_settings', {}, { mode: String(input.mode) }, admin ?? {}).then((r) => r.settings?.mode, (e) => 'refused: ' + String(e?.message ?? e).slice(0, 120))
    if (Array.isArray(input?.bot_copy) && input.bot_copy.length) { // a post that already went to the channel only: a copy «<id>-bot» for the bot's users (the original is never sent twice)
      const list = await postsGet()
      out.bot_copy = []
      for (const id of input.bot_copy.map(String).slice(0, 5)) {
        const src = list.find((p) => p.id === id)
        if (!src) { out.bot_copy.push({ id, error: 'post not found' }); continue }
        const cid = id.replace(/-bot$/, '') + '-bot', at = list.findIndex((p) => p.id === cid)
        if (at >= 0 && list[at].status !== 'draft') { out.bot_copy.push({ id: cid, error: 'already ' + list[at].status }); continue }
        const copy = { ...src, id: cid, title: String(src.title ?? id).slice(0, 80) + ' (ربات)', status: 'draft', toChannel: false, toBot: true, audience: 'bot', when: 0, sentAt: undefined, note: undefined }
        if (at >= 0) list[at] = copy; else list.push(copy)
        out.bot_copy.push({ id: cid, ok: true })
      }
      await postsSet(list)
    }
    if (Array.isArray(input?.send_now) && input.send_now.length) { // «send now» for the listed post ids (the Mini App button does the same); honours the mode: sim = a preview to the administrators only
      out.sent_now = []
      for (const id of input.send_now.slice(0, 5)) out.sent_now.push({ id, ...(await studioRoute('studio_send_now', {}, { id, confirm: true }, admin ?? {}).then((r) => ({ ok: true, mode: r.mode ?? r.result ?? undefined, note: r.note }), (e) => ({ ok: false, error: String(e?.message ?? e).slice(0, 160) }))) })
    }
    const s = await settingsGet(), posts = await postsGet(), t = Math.floor(Date.now() / 1000)
    const when = (w) => (w ? new Date((w + 12600) * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' Tehran' : 'no time')
    out.mode = s.mode + (s.mode === 'live' ? ' (posts go out for real)' : s.mode === 'test' ? ' (only the test channel)' : ' (SIMULATION: nothing reaches the channel or the bot users)')
    out.channel = s.channel || 'NOT SET'
    out.test_channel = s.testChannel || 'not set'
    out.bot_username = s.bot || 'not set'
    if (input?.pump_broadcast) { // send for up to ~25 seconds right now (run it again until broadcast_running is false)
      const c = { ...(await systemContext()), from_id: 0 }
      out.pumped = { more: await broadcastTick(c, true, 25000) }
    }
    if (input?.cancel_broadcast) { await kvSet('broadcast:job', ''); out.broadcast_cancelled = true }
    const rawJob = await kvGet('broadcast:job')
    let job = null
    try { job = rawJob ? JSON.parse(rawJob) : null } catch { job = null }
    out.broadcast_running = !!job
    if (job) out.broadcast = { type: job.type, preview: String(job.text ?? '').replace(/<[^>]+>/g, '').slice(0, 60), sent: job.sent, failed: job.failed, total: job.total, last_user_id: job.last_id, button: job.markup ? 'yes' : 'no', hint: 'advances ~25 users per cron run (each incoming update); cancel it with {"tool":"studio","cancel_broadcast":true}' }
    out.counts = posts.reduce((a, p) => { a[p.status] = (a[p.status] ?? 0) + 1; return a }, {})
    out.posts = posts.filter((p) => !p.occasion).sort((a, b) => (a.when || 9e12) - (b.when || 9e12)).map((p) => ({ id: p.id, title: p.title, status: p.status, when: when(p.when), in_the_past: !!p.when && p.when <= t && p.status === 'scheduled' ? 'due now: sent by the next cron run' : undefined, to: [wantsChannel(p) ? 'channel' : '', wantsBot(p) ? 'bot' : ''].filter(Boolean).join('+') || 'admins', note: p.note || undefined }))
    return out
  }
  return main
})()

// costs: what one GB costs us — the VPN servers (euro, monthly) + the Iranian server (toman, monthly renewal) + the traffic (upload + download) — and what that does to every price and partner tier.
//   npx tgcloud run endpoints/admin_report '{"tool":"costs","eur_rate":<toman per euro>}'                    → the model (nothing written)
//   … '{"tool":"costs","eur_rate":<rate>,"apply":true}'   → stores it as the cost per GB (kv events:cost_gb) used by events, partner gifts and the partner-ready check
//   options: active_users (900) · peak_online (300) · vpn_servers (5) · servers_eur (29.8) · iran_server_toman (980000, monthly renewal) · traffic_tb (30, up+down together; the real month was ~35) · traffic_toman_per_gb (450 for a 10 TB package, 390 for the 35 TB package) · gb_per_tb (1000) · sold_gb (default = traffic_tb × gb_per_tb)
TOOLS.costs = (() => {
  async function main(input, ctx) {
    if (ctx && ctx.initData) throw new EndpointError('forbidden', { code: 'FORBIDDEN' })
    const rate = Number(input?.eur_rate)
    if (!(rate > 0)) return { error: 'eur_rate (toman per euro) is required', usage: `npx tgcloud run endpoints/admin_report '{"tool":"costs","eur_rate":150000}'` }
    const eur = Number(input.servers_eur ?? 29.8), tb = Number(input.traffic_tb ?? 30), perGb = Number(input.traffic_toman_per_gb ?? 450), gbTb = Number(input.gb_per_tb ?? 1000)
    const trafficGb = tb * gbTb, base = Number(input.sold_gb ?? trafficGb)
    const iran = Number(input.iran_server_toman ?? 980000)
    const servers = Math.round(eur * rate), traffic = Math.round(trafficGb * perGb), total = servers + iran + traffic
    const costGb = Math.round(total / base)
    const before = Number(await kvGet('events:cost_gb')) || 1877
    const plans = [[10, 60000], [25, 144000], [40, 200000], [80, 370000], [120, 540000], [200, 900000], [300, 1320000], [400, 1680000]]
    const tiers = [0, 10, 15, 20, 25, 30]
    const m = (gb, price, off) => Math.round((1 - (costGb * gb) / (price * (1 - off / 100))) * 100)
    const users = Number(input.active_users ?? 900), peak = Number(input.peak_online ?? 300), nServers = Number(input.vpn_servers ?? 5)
    const avgMbps = (trafficGb * 8000) / (30 * 86400) // GB per month → megabit per second, averaged over the month
    const out = {
      people_and_load: {
        active_users: users, peak_online: peak, gb_per_active_user: Math.round((trafficGb / users) * 10) / 10, cost_per_active_user_toman: Math.round(total / users),
        cost_per_peak_online_user_toman: Math.round(total / peak), users_online_per_vpn_server_at_peak: Math.round(peak / nServers),
        average_mbps_all_servers: Math.round(avgMbps), average_mbps_per_server: Math.round(avgMbps / nServers), peak_mbps_per_server_if_4x_average: Math.round((avgMbps * 4) / nServers),
      },
      inputs: { servers_eur: eur, eur_rate: rate, iran_server_toman: iran, traffic_gb_per_month: trafficGb, traffic_toman_per_gb: perGb, gb_basis: base },
      monthly_toman: { vpn_servers_eur: servers, iran_server: iran, traffic, total },
      cost_per_gb: { new: costGb, parts: { vpn_servers: Math.round(servers / base), iran_server: Math.round(iran / base), traffic: Math.round(traffic / base) }, before, change_pct: Math.round(((costGb - before) / before) * 100) },
      margin_pct_by_plan_and_tier: plans.map(([gb, price]) => ({ gb, retail: price, ...Object.fromEntries(tiers.map((t) => [t ? `partner_${t}pct` : 'customer', m(gb, price, t)])) })),
      note: 'VPN servers + Iranian server + traffic only: bot hosting, the payment relay server, domains, gateway fees and support are NOT in this number',
    }
    if (input.apply) { await kvSet('events:cost_gb', String(costGb)); await kvSet('costs:model', JSON.stringify({ ...out.inputs, total, costGb, at: Math.floor(Date.now() / 1000) })); out.applied = `events:cost_gb = ${costGb}` }
    return out
  }
  return main
})()

// expenses: what the books say we spend — per Jalali month, by kind, with the biggest items — to see ALL costs (servers, domains, tools, fees, people), not only the ones in the cost model.
//   npx tgcloud run endpoints/admin_report '{"tool":"expenses"}'              (last 3 months)      ·  '{"tool":"expenses","months":6}'
TOOLS.expenses = (() => {
  async function main(input, ctx) {
    if (ctx && ctx.initData) throw new EndpointError('forbidden', { code: 'FORBIDDEN' })
    const months = Math.max(1, Math.min(12, Number(input?.months ?? 3)))
    const since = Math.floor(Date.now() / 1000) - months * 31 * 86400
    const rows = await all(sql`SELECT CAST(amount AS INTEGER) AS amount, description, CAST(created_at AS INTEGER) AS t, COALESCE(NULLIF(kind, ''), 'general') AS kind FROM expenses WHERE CAST(created_at AS INTEGER) >= ${since} ORDER BY t DESC LIMIT 5000`)
    const by = {}
    for (const r of rows) {
      const m = jdate('Y/m', r.t, true)
      const b = (by[m] ??= { total: 0, count: 0, by_kind: {}, items: {} })
      if (r.kind === 'dividend') { b.dividends = (b.dividends ?? 0) + r.amount; continue } // partners' withdrawals are not a cost
      b.total += r.amount; b.count++
      b.by_kind[r.kind] = (b.by_kind[r.kind] ?? 0) + r.amount
      const key = String(r.description ?? '').replace(/[0-9۰-۹,٬./:-]+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 60) || '(no description)'
      b.items[key] = (b.items[key] ?? 0) + r.amount
    }
    const out = { note: 'from the expenses table (the panel «داده‌های حسابداری» and the bot commands); partner withdrawals (dividend) are listed apart and are not counted as a cost', months: {} }
    for (const m of Object.keys(by).sort().reverse()) {
      const b = by[m]
      out.months[m] = { total: b.total, entries: b.count, ...(b.dividends ? { dividends_not_counted: b.dividends } : {}), by_kind: Object.fromEntries(Object.entries(b.by_kind).sort((a, c) => c[1] - a[1])), biggest_items: Object.entries(b.items).sort((a, c) => c[1] - a[1]).slice(0, 12).map(([item, amount]) => ({ item, amount })) }
    }
    if (!Object.keys(out.months).length) out.empty = 'no expenses recorded in this period: enter the servers, domains and tools in the accounting data (or tell me the amounts)'
    return out
  }
  return main
})()

// panel_read: READ-ONLY look at everything the panel has about ONE country: its hosts (tcp = direct, tunnel = through Iran), the nodes, and the inbounds those hosts use. Secrets are hidden.
//   npx tgcloud run endpoints/admin_report '{"tool":"panel_read","country":"FI"}'                 (add "match":"<old ip or domain>" to also catch hosts that mention it)
TOOLS.panel_read = (() => {
  async function main(input, ctx) {
    if (ctx && ctx.initData) throw new EndpointError('forbidden', { code: 'FORBIDDEN' })
    const country = String(input?.country ?? 'FI').toUpperCase(), match = String(input?.match ?? '')
    const panels = await all(sql`SELECT name_panel FROM marzban_panel WHERE status = 'active' ORDER BY code_panel`)
    const out = { country, panels: [] }
    for (const p of panels) {
      const name = p.name_panel
      const hostsRaw = await panelGet(name, '/api/hosts')
      const hosts = Array.isArray(hostsRaw) ? hostsRaw : Array.isArray(hostsRaw?.hosts) ? hostsRaw.hosts : []
      const mine = hostsOfCountry(hosts, country, match)
      const nodesRaw = await panelGet(name, '/api/nodes')
      const nodes = Array.isArray(nodesRaw) ? nodesRaw : Array.isArray(nodesRaw?.nodes) ? nodesRaw.nodes : []
      const core = await panelGet(name, '/api/core/config')
      const tags = new Set(mine.map((h) => h.inbound_tag).filter(Boolean))
      const inbounds = Array.isArray(core?.inbounds) ? core.inbounds.filter((i) => tags.has(i.tag)) : []
      out.panels.push({
        panel: name,
        hosts_total: hosts.length,
        hosts: mine,
        nodes: redact(nodes.map((n) => ({ id: n.id, name: n.name, address: n.address, port: n.port, api_port: n.api_port, status: n.status, message: n.message, xray_version: n.xray_version, usage_coefficient: n.usage_coefficient }))),
        inbounds_used_by_these_hosts: redact(inbounds),
        errors: [hostsRaw?.error && `hosts: ${hostsRaw.error}`, nodesRaw?.error && `nodes: ${nodesRaw.error}`, core?.error && `core: ${core.error}`].filter(Boolean),
        note: nodes.length === 0 ? 'no nodes listed: the panel may run its own xray (no remote node) — then the exit is the panel server itself' : undefined,
      })
    }
    return out
  }
  return main
})()

TOOLS.problems = (() => {
// How many people run into trouble? (CLI only, read-only, counts only: no user ids, names, card numbers)
//   npx tgcloud run endpoints/admin_report '{"tool":"problems","days":7}'
// Sources: Payment_report (by method and status, abandoned = opened a payment and never paid afterwards), service_other (renewals),
// invoices that failed to be created, the order-failure log (last 300 lines), the «سفارشتون رسید؟» answers, the renew/purchase funnel counters.
const tsOf = (s) => { s = String(s ?? ''); if (/^\d{9,}$/.test(s)) return Number(s); const m = /^(\d{4})[/-](\d{2})[/-](\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(s); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000 - 12600 : 0 }
const tehranStr = (t) => new Date((t + 12600) * 1000).toISOString().slice(0, 19).replace('T', ' ').replace(/-/g, '/')
const dayKey = (t) => new Date((t + 12600) * 1000).toISOString().slice(0, 10).replace(/-/g, '')
const top = (m, n = 8) => Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, n)

async function main(input, ctx) {
  if (ctx && ctx.initData) throw new EndpointError('forbidden', { code: 'FORBIDDEN' })
  const days = Math.min(60, Math.max(1, Number(input?.days) || 7)), t = Math.floor(Date.now() / 1000), from = t - days * 86400
  const since = tehranStr(from), out = { days }
  const pr = await all(sql`SELECT id_user, Payment_Method AS m, payment_Status AS s, time, id_invoice FROM Payment_report WHERE time >= ${since}`)
  const byMs = {}, usersBy = {}
  for (const r of pr) { const k = `${r.m}/${r.s}`; byMs[k] = (byMs[k] || 0) + 1; (usersBy[k] ||= new Set()).add(r.id_user) }
  out.payments = Object.fromEntries(Object.entries(byMs).sort().map(([k, n]) => [k, `${n} rows · ${usersBy[k].size} users`]))
  const paidUsers = new Set(pr.filter((r) => r.s === 'paid').map((r) => r.id_user))
  const opened = {}
  for (const r of pr) if (r.s !== 'paid') (opened[r.m] ||= new Set()).add(r.id_user)
  out.opened_a_payment_and_never_paid = Object.fromEntries(Object.entries(opened).map(([m, set]) => [m, [...set].filter((u) => !paidUsers.has(u)).length]))
  out.opened_a_payment_users = new Set(pr.map((r) => r.id_user)).size
  out.paid_users = paidUsers.size
  const waiting = await all(sql`SELECT time FROM Payment_report WHERE payment_Status = 'waiting'`)
  out.receipts_waiting_now = { total: waiting.length, over_30_min: waiting.filter((r) => t - tsOf(r.time) > 1800).length, over_6_h: waiting.filter((r) => t - tsOf(r.time) > 21600).length, oldest_h: waiting.length ? Math.round(Math.max(...waiting.map((r) => t - tsOf(r.time))) / 3600) : 0 }
  try {
    const so = await all(sql`SELECT id_user, type, status FROM service_other WHERE time >= ${since} AND type = 'extend_user'`)
    const st = {}; for (const r of so) st[String(r.status).toLowerCase()] = (st[String(r.status).toLowerCase()] || 0) + 1
    const okU = new Set(so.filter((r) => String(r.status).toLowerCase() === 'paid').map((r) => r.id_user))
    out.renewals = { by_status: st, users_with_a_renewal_attempt: new Set(so.map((r) => r.id_user)).size, users_who_never_completed: [...new Set(so.map((r) => r.id_user))].filter((u) => !okU.has(u)).length }
  } catch (e) { out.renewals = { error: String(e?.message ?? e).slice(0, 80) } }
  out.invoices_unsuccessful_total = Number((await one(sql`SELECT COUNT(*) AS n FROM invoice WHERE Status = 'Unsuccessful'`)).n)
  const lines = String((await kvGet('log:order_failures')) || '').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter((x) => x && x.at >= from)
  const kinds = {}, reasons = {}
  for (const x of lines) { kinds[x.kind] = (kinds[x.kind] || 0) + 1; const r = String(x.reason ?? '').replace(/[0-9]{4,}/g, '#').slice(0, 70); reasons[r] = (reasons[r] || 0) + 1 }
  out.order_failures = { rows: lines.length, users: new Set(lines.map((x) => x.user)).size, by_kind: top(kinds), top_reasons: top(reasons), note: 'the log keeps only the last 300 lines' }
  out.nudge_answers = { arrived_ok: Number(await kvGet('care:n:nudge:ok')) || 0, not_arrived: Number(await kvGet('care:n:nudge:no')) || 0, want_help: Number(await kvGet('care:n:nudge:help')) || 0 }
  const fun = {}
  for (let i = 0; i < days; i++) { const d = dayKey(t - i * 86400); for (const k of ['renew_open', 'renew_skip_list', 'renew_list', 'renew_page', 'buy_open']) fun[k] = (fun[k] || 0) + (Number(await kvGet(`funnel:${d}:${k}`)) || 0) }
  out.funnel_counters = { ...fun, note: 'counting started with this version; older days are 0' }
  return out
}
  return main
})()

// fees: the gateway fee (Tetraminator = 12% of every paid payment) is booked as an expense «کارمزد درگاه و بانک» in the stats AND in the ledger.
//   npx tgcloud run endpoints/admin_report '{"tool":"fees"}'                                  → the percent, and what it means for the last 30 days (nothing written)
//   … '{"tool":"fees","tetraminator":12}'    → store the percent (0 = no fee); the ledger re-posts the old payments at the next sync (or now with "sync":true)
TOOLS.fees = (() => {
  const tsOf = (s) => { s = String(s ?? ''); if (/^\d{9,}$/.test(s)) return Number(s); const m = /^(\d{4})[/-](\d{2})[/-](\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(s); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000 - 12600 : 0 }
  async function main(input, ctx) {
    if (ctx && ctx.initData) throw new EndpointError('forbidden', { code: 'FORBIDDEN' })
    const out = {}
    if (input && 'tetraminator' in input) {
      const v = Number(input.tetraminator)
      if (!(v >= 0 && v < 100)) return { error: 'tetraminator must be a percent from 0 to 99' }
      await kvSet('accounting:fee_pct:tetraminator', String(v)); out.stored = v
    }
    const pct = await gatewayFeePct('tetraminator'), days = Math.min(365, Math.max(1, Number(input?.days) || 30)), t = Math.floor(Date.now() / 1000)
    const rows = (await all(sql`SELECT price, time FROM Payment_report WHERE Payment_Method = 'tetraminator' AND payment_Status = 'paid'`)).filter((r) => t - tsOf(r.time) <= days * 86400)
    const gross = rows.reduce((a, r) => a + (Number(String(r.price ?? '').replace(/[^0-9]/g, '')) || 0), 0)
    out.tetraminator = { fee_percent: pct, days, paid_payments: rows.length, gross_toman: gross, fee_toman: gatewayFee(gross, pct), net_after_fee_toman: gross - gatewayFee(gross, pct) }
    out.ledger_fee_applied = (await finSetting('legacy_fee_applied', '')) || 'not yet'
    if (input?.sync) out.ledger_sync = await finSyncLegacy(20000).then((r) => ({ posted: r.legacy_payment, reposted: r.reposted, issues: r.issues.slice(0, 5) }), (e) => ({ error: String(e?.message ?? e).slice(0, 160) }))
    out.note = 'the same percent feeds the dashboard stats (آمار) and the ledger; past periods change too. A fee you already typed as an expense by hand would be counted twice: remove it.'
    return out
  }
  return main
})()

// marketers: who brought how many (campaigns = the marketers' links). Counts now; the percent is added later on the campaign (pays_commission + commission_percent) and the same report then shows the commission.
//   npx tgcloud run endpoints/admin_report '{"tool":"marketers"}'
TOOLS.marketers = (() => {
  async function main(input, ctx) {
    if (ctx && ctx.initData) throw new EndpointError('forbidden', { code: 'FORBIDDEN' })
    const bot = String((await kvGet('config:usernamebot')) || '').replace(/^@+/, ''), o = await referralOverview()
    const rows = o.links.map((l) => ({
      name: l.name, code: l.code, active: !!l.active,
      type: l.platform === 'partner' ? 'partner-recruitment (the plain link opens the partnership page)' : 'ordinary campaign',
      partner_link: bot ? `https://t.me/${bot}?start=ag_${l.code}` : 'set config:usernamebot', customer_link: bot ? `https://t.me/${bot}?start=${l.code}` : null,
      give_the_marketer: bot ? (l.platform === 'partner' ? `https://t.me/${bot}?start=${l.code}` : `https://t.me/${bot}?start=ag_${l.code}`) : null,
      brought: l.signups, partner_requests: l.partner_requests, waiting: l.partners_waiting, approved: l.partners_approved, partners_now: l.partners_now,
      buyers: l.buyers, orders: l.orders, revenue_toman: l.revenue, of_which_renewals_toman: l.renewal_revenue,
      commission_percent: l.percent, commission_toman: l.commission, paid_toman: l.paid, due_toman: l.due,
    }))
    const sum = (k) => rows.reduce((a, r) => a + (Number(r[k]) || 0), 0)
    return { marketers: rows, totals: { brought: sum('brought'), partner_requests: sum('partner_requests'), approved: sum('approved'), buyers: sum('buyers'), revenue_toman: sum('revenue_toman') },
      note: 'brought = people who started the bot through the link; revenue = new purchases + paid renewals of the people he brought; a person belongs to the first marketer whose link he used. Percent: set it on the campaign later (pays_commission + commission_percent); commission/due are then filled in here and in the Mini App.' }
  }
  return main
})()

// partner_prices: what a customer (f), a partner (n) and an advanced partner (n2) really pay. A partner sees ONLY the products whose agent column is his own type, and the tier percent
// (user.pricediscount) is taken off that price — so if the «n» list is already cheaper than the customer list, the two discounts STACK. This shows the numbers side by side (read-only).
//   npx tgcloud run endpoints/admin_report '{"tool":"partner_prices"}'
TOOLS.partner_prices = (() => {
  async function main(input, ctx) {
    if (ctx && ctx.initData) throw new EndpointError('forbidden', { code: 'FORBIDDEN' })
    const rows = await all(sql`SELECT code_product, name_product, price_product, Volume_constraint AS gb, Service_time AS days, Location AS loc, agent, status_product FROM product`)
    const num = (v) => Number(String(v ?? '').replace(/[^0-9.]/g, '')) || 0
    const by = { f: [], n: [], n2: [] }, other = {}
    for (const r of rows) { if (by[r.agent]) by[r.agent].push(r); else other[r.agent] = (other[r.agent] || 0) + 1 }
    const tiers = await tiersGet()
    const key = (r) => `${r.loc}|${num(r.gb)}|${num(r.days)}`
    const fMap = new Map(by.f.map((r) => [key(r), r]))
    const out = { products_per_list: { f_customer: by.f.length, n_partner: by.n.length, n2_credit_partner: by.n2.length, other_agent_values: other }, tiers: tiers.map((t) => `${t.name}: from ${t.gb} GB/30d → ${t.pct}%`) }
    out.partner_list = by.n.slice(0, 30).map((r) => {
      const list = fMap.get(key(r)), p = num(r.price_product)
      return { gb: num(r.gb), days: num(r.days), partner_list_price: p, customer_price: list ? num(list.price_product) : null, partner_list_vs_customer: list && num(list.price_product) ? Math.round((p / num(list.price_product) - 1) * 1000) / 10 + '%' : 'no matching customer product',
        after_tier: Object.fromEntries(tiers.map((t) => [t.name + ' ' + t.pct + '%', Math.round(p - (p * t.pct) / 100)])) }
    })
    const w = []
    if (!by.n.length) w.push('NO partner (n) products: a partner would see an EMPTY price list. Create the n list (the tier percent is applied on top of it).')
    const lower = out.partner_list.filter((r) => typeof r.partner_list_vs_customer === 'string' && /^-/.test(r.partner_list_vs_customer))
    if (lower.length) w.push(`${lower.length} partner products are ALREADY cheaper than the customer price: the tier percent stacks on top (a double discount).`)
    if (by.n.length && by.n.some((r) => !fMap.has(key(r)))) w.push('some partner products have no customer product with the same location / GB / days (cannot be compared).')
    out.warnings = w
    out.how = 'partner price = (price of the product row whose agent = the partner type) minus pricediscount percent (the tier). Custom-volume plans use the per-GB price saved per agent type on the panel, with the same percent taken off.'
    return out
  }
  return main
})()

// partner_rules: how a new partner starts. Came through a marketer / from us → the first tier (10%) at once. A walk-in applicant → the partner list at once, the tier percent after a first wallet charge of `min_charge`.
//   npx tgcloud run endpoints/admin_report '{"tool":"partner_rules"}'                       → the rules and who is waiting for the first charge
//   … '{"tool":"partner_rules","min_gb":20,"grace_days":30,"warn_days":7,"tests":3}'  → the minimum sales per 30 days to keep the partner price, the grace and warning periods, and the extra free tests given at approval
//   … '{"tool":"partner_rules","tier_pcts":[10,12,15,18,20]}'  → change ONLY the tier discounts (one number per tier, thresholds stay); the output shows the margin of every tier at the stored cost per GB
//   … '{"tool":"partner_rules","min_charge":300000}'                                          → set the minimum first charge in toman (0 = no minimum: everybody gets the tier at once)
TOOLS.partner_rules = (() => {
  async function main(input, ctx) {
    if (ctx && ctx.initData) throw new EndpointError('forbidden', { code: 'FORBIDDEN' })
    const out = {}
    if (input && 'min_charge' in input) { const v = Number(input.min_charge); if (!(v >= 0 && v <= 100000000)) return { error: 'min_charge must be 0 to 100,000,000 toman' }; await minChargeSet(v); out.stored = v }
    const patch = {}
    for (const [k, to] of [['min_gb', 'minGb'], ['grace_days', 'graceDays'], ['warn_days', 'warnDays'], ['tests', 'tests']]) if (input && k in input) patch[to] = input[k]
    if (Object.keys(patch).length) { try { out.stored_rules = await rulesSet(patch) } catch (e) { return { error: String(e?.message ?? e) } } }
    out.keep_the_price = await rulesGet().then((r) => ({ min_gb_per_30_days: r.minGb, grace_days_after_approval: r.graceDays, warning_days_before_the_price_goes_back: r.warnDays, extra_free_tests_at_approval: r.tests, note: 'only partners approved/invited after this version are counted (they have a start day); trial partners are exempt; works only in live partner mode; 0 = off' }))
    if (input && 'brand_on' in input) { await kvSet('partner:brand_on', input.brand_on ? '1' : '0'); out.stored_brand_on = !!input.brand_on }
    if (input && 'brand_min' in input) { const t = (await tiersGet()).find((x) => x.id === String(input.brand_min)); if (!t) return { error: 'brand_min must be a tier id', tiers: (await tiersGet()).map((x) => x.id + ' = ' + x.name) }; await kvSet('partner:brand_min', t.id); out.stored_brand_min = t.id }
    if (input && 'tier_pcts' in input) { // only the percents change (names, ids and the GB thresholds stay); existing partners move down only through the normal 2-month rule
      const cur = await tiersGet(), want = Array.isArray(input.tier_pcts) ? input.tier_pcts : []
      if (want.length !== cur.length) return { error: `tier_pcts needs ${cur.length} numbers (one per tier: ${cur.map((t) => t.name).join(', ')})` }
      try { out.stored_tiers = (await tiersSet(cur.map((t, i) => ({ ...t, pct: want[i] })))).map((t) => `${t.name}: from ${t.gb} GB → ${t.pct}%`) } catch (e) { return { error: String(e?.message ?? e) } }
    }
    const tiers = await tiersGet()
    const costGb = Number(await kvGet('events:cost_gb')) || 1877, otherPct = 13 // gateway fees + support + the marketer's 5%
    const mg = (gb, price, off) => Math.round((1 - (costGb * gb) / (price * (1 - off / 100))) * 100)
    out.tiers_now = tiers.map((t) => ({ tier: t.name, from_gb_30d: t.gb, discount_pct: t.pct, margin_pct_40gb_plan: mg(40, 200000, t.pct), margin_pct_400gb_plan: mg(400, 1680000, t.pct), net_after_13pct_costs_400gb: mg(400, 1680000, t.pct) - otherPct, cost_per_gb_used: costGb }))
    const waiting = (await all(sql`SELECT key FROM kv WHERE key LIKE 'partner:need:%' AND value != ''`)).length
    const br = await brandSettings()
    out.brand_name = { on: br.on, from_tier: `${br.minName} (${br.minPct}%)`, format: '{name}_{7 digits}, e.g. mobile_aria_3948945', how_to_change: '{"tool":"partner_rules","brand_on":true,"brand_min":"<tier id>"} (tier ids: ' + tiers.map((x) => x.id).join(', ') + ')' }
    out.rules = { first_tier_percent: tiers[0].pct, min_first_charge_toman: await minChargeGet(), default_min_charge_toman: DEFAULT_MIN_CHARGE, referred: 'marketer link (ag_ / campaign code) or an invitation from us → the first tier at once', walk_in: 'no marketer → partner list at once, the tier percent and the welcome package only after the first charge of min_first_charge_toman' }
    out.partners_waiting_for_first_charge = waiting
    return out
  }
  return main
})()

// sub_links: why can't customers import their subscription? Shows which domain the links point to, whether that domain (and the panels) answer from the cloud, what the bot shows
// customers today, and (map mode) the old-link map «order → panel link» for a redirect server. Read-only.
//   npx tgcloud run endpoints/admin_report '{"tool":"sub_links"}'
//   … '{"tool":"sub_links","map":true,"offset":0}'    → one page of the map (about 8000 characters); scripts/sub_map.sh walks all pages and writes the file
TOOLS.sub_links = (() => {
  const probe = async (url) => { try { const r = await withTimeout(fetch(url, { method: 'GET', redirect: 'manual', ...abortAfter(8000) }), 8000); return { reachable: true, http: r.status } } catch (e) { return { reachable: false, error: String((e && e.message) || e).slice(0, 80) } } }
  const host = (u) => { const m = /^[a-z]+:\/\/([^/:?#]+)/i.exec(String(u ?? '')); return m ? m[1] : '' }
  async function main(input, ctx) {
    if (ctx && ctx.initData) throw new EndpointError('forbidden', { code: 'FORBIDDEN' })
    const domain = String((await kvGet('config:domainhosts')) || '').trim()
    const panels = await all(sql`SELECT name_panel, type, status, url_panel, subproxy, linksubx FROM marzban_panel`)
    if (input?.map) {
      const offset = Math.max(0, Number(input.offset) || 0), maxChars = Math.min(9000, Math.max(1000, Number(input.max_chars) || 8000))
      const total = Number((await one(sql`SELECT COUNT(*) AS n FROM invoice`)).n)
      const batch = await all(sql`SELECT id_invoice, username, Service_location FROM invoice ORDER BY id_invoice LIMIT 60 OFFSET ${offset}`)
      const linksByPanel = {}, errors = []
      const skipped = [], panelInfo = {}
      for (const name of [...new Set(batch.map((r) => r.Service_location))]) {
        const st = panels.find((x) => x.name_panel === name)?.status
        if (st !== 'active') { linksByPanel[name] = {}; skipped.push(`${name} (${st ?? 'unknown panel'})`); continue } // a disabled or deleted panel: its orders count as «missing», the map is built from the panels that work
        const r = await panelSubLinksFor(name, batch.filter((x) => x.Service_location === name).map((x) => x.username)); linksByPanel[name] = r.links; panelInfo[name] = { users_on_panel: r.users ?? 0, links_found_for_this_page: r.withLink ?? 0, looked_up_one_by_one: r.lookedUp ?? 0 }; if (r.error) errors.push(`${name}: ${r.error}`)
      }
      const out = [], miss = []
      let used = 0, taken = 0
      for (const r of batch) {
        const b = buildSubMapLines([r], linksByPanel)
        const line = b.lines[0]
        if (line !== undefined && used + line.length + 1 > maxChars) break
        taken++; if (line === undefined) miss.push(1); else { out.push(line); used += line.length + 1 }
      }
      const next = offset + taken
      return { offset, next: next < total ? next : null, total, count: out.length, missing: miss.length, errors, skipped, panels: panelInfo, sample_order_ids: batch.slice(0, 2).map((r) => ({ order: r.id_invoice, username: r.username, panel: r.Service_location })), text: out.join('\n') }
    }
    const out = { bot_domain: domain || 'NOT SET (config:domainhosts)' }
    if (domain) out.bot_domain_answers = await probe(`https://${domain}/`)
    const inv = await one(sql`SELECT COUNT(*) AS n, SUM(CASE WHEN Status IN ('active','sendedwarn','send_on_hold','end_of_time','end_of_volume') THEN 1 ELSE 0 END) AS live FROM invoice`)
    out.invoices = { total: Number(inv.n), live: Number(inv.live) }
    out.panels = []
    for (const p of panels) {
      const proxied = (p.subproxy || 'onsubproxy') !== 'offsubproxy'
      const subHost = host(p.linksubx) || host(p.url_panel)
      out.panels.push({ name: p.name_panel, type: p.type, status: p.status, panel_host: host(p.url_panel), panel_answers: await probe(String(p.url_panel).replace(/\/+$/, '') + '/'), customers_get_links_on: proxied ? `the BOT domain (${domain || '?'}/sub/<order>)` : `the panel's own domain (${subHost})`, subproxy: p.subproxy || 'onsubproxy (default)', sub_host: subHost, sub_host_answers: subHost && subHost !== host(p.url_panel) ? await probe('https://' + subHost + '/') : 'same as the panel' })
    }
    for (const p of out.panels) if (p.status === 'active') { p.link_shape = await panelSubShape(p.name) } // what a customer's link really looks like (token hidden)
    const verdict = []
    for (const p of out.panels) if (p.link_shape && p.link_shape.port && ![80, 443].includes(p.link_shape.port)) verdict.push(`customers' links of «${p.name}» use the NON-STANDARD port ${p.link_shape.port} (${p.link_shape.shape}): many networks and some apps block or throttle it, and the cloud cannot test it — check the certificate on that port and consider serving the subscription on 443 behind a reverse proxy`)
    const proxiedPanels = out.panels.filter((p) => /BOT domain/.test(p.customers_get_links_on))
    if (domain && out.bot_domain_answers && !out.bot_domain_answers.reachable && proxiedPanels.length) verdict.push(`the bot domain ${domain} does NOT answer from the cloud, and ${proxiedPanels.length} panel(s) still give customers links on it: those imports and refreshes fail`)
    if (domain && out.bot_domain_answers && out.bot_domain_answers.reachable && out.bot_domain_answers.http >= 500) verdict.push(`the bot domain answers with HTTP ${out.bot_domain_answers.http}`)
    for (const p of out.panels) if (p.panel_answers && !p.panel_answers.reachable) verdict.push(`panel «${p.name}» does not answer: ${p.panel_answers.error}`)
    for (const p of out.panels) if (p.status === 'active' && p.sub_host_answers && typeof p.sub_host_answers === 'object' && !p.sub_host_answers.reachable) verdict.push(`the subscription host ${p.sub_host} of the ACTIVE panel «${p.name}» fails from the cloud: ${p.sub_host_answers.error}${/TLS|certificate/i.test(p.sub_host_answers.error) ? ' — an expired or wrong certificate makes every app refuse the link (check: certbot certificates)' : ''}`)
    if (!proxiedPanels.length && out.panels.length) verdict.push('new links come straight from the panel (native). Old links that customers already hold may still point to the bot domain: check that domain.')
    out.verdict = verdict.length ? verdict : ['nothing obviously wrong from here']
    out.fix = 'old links on a dead domain: point that domain at the PasarGuard server and serve a redirect map (pasarguard/README.md §3); build the map with scripts/sub_map.sh'
    return out
  }
  return main
})()

export default async function (input, ctx) {
  if (ctx && ctx.initData) throw new EndpointError('forbidden', { code: 'FORBIDDEN' })
  const fn = TOOLS[String(input?.tool ?? '')]
  if (!fn) return { tools: Object.keys(TOOLS), usage: `npx tgcloud run endpoints/admin_report '{"tool":"<one of tools>"}'` }
  return fn(input, ctx)
}

// The seven CLI diagnostics live in ONE endpoint (the platform allows 100 modules per app). Each tool must still work; none may be reachable from the Mini App.
//   node --no-warnings --import ./register.mjs admin_report_test.mjs <export dir>
import { seed } from './seed.mjs'
import { db } from 'sdk'
import { sql } from 'sdk/db'
import fs from 'node:fs'
let fails = 0
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' ' + extra}`); if (!ok) fails++ }
await seed(process.argv[2])
const h = (await import('../tgcloud/endpoints/admin_report.js')).default
check('a Mini App call is refused', await h({ tool: 'diag' }, { initData: { user: { id: 1 } } }).then(() => false, () => true))
const list = await h({}, {})
check('without a tool it lists the tools', Array.isArray(list.tools) && list.tools.length === 23, JSON.stringify(list))
await db.run(sql`DELETE FROM PaySetting WHERE NamePay IN ('tetraminator_api_key')`)
const run = async (tool, extra = {}) => h({ tool, ...extra }, {})
const diag = await run('diag'); check('diag: runtime, db speed, cron, gateways, mode', diag.runtime && diag.db_ms && diag.cron && diag.gateways && 'mode' in diag, Object.keys(diag).join())
const act = await run('activity'); check('activity: per-day counts and the last times', Object.keys(act.days).length === 8 && act.last && act.cron, Object.keys(act).join())
const pays = await run('payments'); check('payments: last payments, relay, cron, health, settings', pays.last_payments.length > 0 && pays.relay && pays.cron && pays.settings && Array.isArray(pays.waiting_rows), Object.keys(pays).join())
const tet = await run('tetra'); check('tetra: config and orders', tet.config && Array.isArray(tet.orders) && typeof tet.how_to_read === 'string', Object.keys(tet).join())
const prb = await run('problems', { days: 3 }); check('problems: payments, renewals, failures, nudges, funnel (counts only)', prb.payments && prb.renewals && prb.order_failures && prb.nudge_answers && prb.funnel_counters && prb.receipts_waiting_now && !/"(id_user|user)":"?\d{6,}/.test(JSON.stringify(prb)), Object.keys(prb).join())
const pp = await run('partner_prices'); check('partner_prices: counts per list, tiers, how the price is built', pp.products_per_list && Array.isArray(pp.tiers) && pp.tiers.length >= 2 && Array.isArray(pp.warnings) && typeof pp.how === 'string', Object.keys(pp).join())
const prl = await run('partner_rules', { min_charge: 250000 }); check('partner_rules: shows and sets the minimum first charge', prl.stored === 250000 && prl.rules.min_first_charge_toman === 250000 && prl.rules.first_tier_percent === 10, JSON.stringify(prl))
const tp0 = await run('partner_rules'); const oldPcts = tp0.tiers_now.map((x) => x.discount_pct)
const tp = await run('partner_rules', { tier_pcts: [10, 12, 15, 18, 20] }); check('partner_rules: only the tier discounts change (10/12/15/18/20), with the margin shown per tier', tp.stored_tiers.length === 5 && tp.tiers_now.map((x) => x.discount_pct).join() === '10,12,15,18,20' && tp.tiers_now.every((x) => typeof x.margin_pct_400gb_plan === 'number') && tp.tiers_now[0].from_gb_30d === 0, JSON.stringify(tp.tiers_now[4]))
check('partner_rules: a wrong number of tiers or a deeper-than-allowed discount is refused', !!(await run('partner_rules', { tier_pcts: [10, 12] })).error && !!(await run('partner_rules', { tier_pcts: [10, 12, 15, 18, 90] })).error)
await run('partner_rules', { tier_pcts: oldPcts })
const pb = await run('partner_rules', { brand_on: true, brand_min: (await run('partner_rules')).brand_name.how_to_change.match(/tier ids: ([a-z0-9_]+)/)[1] }); check('partner_rules: the brand name can be switched on from the CLI', pb.stored_brand_on === true && pb.brand_name.on === true && /7 digits/.test(pb.brand_name.format), JSON.stringify(pb.brand_name))
await run('partner_rules', { brand_on: false })
await run('partner_rules', { min_charge: 300000 })
const sl = await run('sub_links'); check('sub_links: the bot domain, the invoices, every panel with how customers get links, and a verdict', 'bot_domain' in sl && sl.invoices && Array.isArray(sl.panels) && Array.isArray(sl.verdict) && sl.verdict.length >= 1 && typeof sl.fix === 'string', Object.keys(sl).join())
const slm = await run('sub_links', { map: true, offset: 0 }); check('sub_links map mode: a page with an offset, a next pointer, counts and text (nothing leaks when the panels do not answer)', slm.offset === 0 && typeof slm.text === 'string' && typeof slm.total === 'number' && (slm.next === null || slm.next > 0) && Array.isArray(slm.errors), JSON.stringify(slm).slice(0, 200))
const { buildSubMapLines } = await import('../tgcloud/lib/panel.js')
const bl = buildSubMapLines([{ id_invoice: 'a1b2', username: 'u1', Service_location: 'P' }, { id_invoice: 'c3d4', username: 'gone', Service_location: 'P' }, { id_invoice: 'bad id', username: 'u1', Service_location: 'P' }, { id_invoice: 'e5f6', username: 'u1', Service_location: 'Other' }], { P: { u1: 'https://sub.example/sub/TOKEN1' } })
check('the map lines: «order link»; orders with no live service, a bad id, or another panel are counted as missing', bl.lines.length === 1 && bl.lines[0] === 'a1b2 https://sub.example/sub/TOKEN1' && bl.missing === 3, JSON.stringify(bl))
const srv = await run('servers'); check('servers: the catalog', Array.isArray(srv.servers) && srv.best, Object.keys(srv).join())
const sup = await run('support_export', { limit: 3 }); check('support_export runs', sup && typeof sup === 'object', JSON.stringify(sup).slice(0, 80))
const ch = await run('channel_stats'); check('channel_stats runs', ch && typeof ch === 'object', JSON.stringify(ch).slice(0, 80))
await db.run(sql`INSERT INTO invoice (id_user, id_invoice, username, time_sell, Service_time, Volume, price_product, Status, name_product, Service_location) VALUES ('9301', 'cust1', 'svc9301', ${String(Math.floor(Date.now() / 1000) - 86400)}, '3', '10', '60000', 'active', 'پلن ۳ روزه', 'nopanel')`)
const cu = await run('customer', { user: '9301' }); check('customer: services with the plan days, the changes and the payments', cu.found === false && cu.services.length === 1 && cu.services[0].plan_days === 3 && cu.services[0].service === 'svc9301' && Array.isArray(cu.changes) && Array.isArray(cu.payments), JSON.stringify(cu).slice(0, 200))
check('customer without an id explains the usage', (await run('customer', {})).usage.includes('customer'))
const pr = await run('partner_ready'); check('partner_ready: a verdict, checks and the price list', typeof pr.verdict === 'string' && pr.checks.length >= 6 && Array.isArray(pr.partner_prices) && pr.products_by_agent, JSON.stringify(pr).slice(0, 200))
const SV = await import('../tgcloud/lib/servers.js')
const hostsX = [
  { id: 1, remark: '🇫🇮 ☁️ فنلاند', address: '1.2.3.4', port: 443, security: 'tls', sni: 'a.example', inbound_tag: 'fi-tcp' },
  { id: 2, remark: '🇫🇮 🇮🇷 تونل فنلاند', address: 'ir1.example', port: 8443, inbound_tag: 'fi-tunnel' },
  { id: 3, remark: '🇩🇪 ☁️ آلمان', address: '5.6.7.8', port: 443, inbound_tag: 'de-tcp' },
  { id: 4, remark: 'سرور جدید', address: '1.2.3.4', port: 2053, inbound_tag: 'other' },
  { id: 5, remark: '⌛ 12 روز', address: '0.0.0.0', port: 1 },
]
const fiH = SV.hostsOfCountry(hostsX, 'FI')
check('panel_read: the Finland hosts are found by the flag, tcp = direct and tunnel = through Iran; other countries and info lines are left out', fiH.length === 2 && fiH.find((h) => h.id === 1).kind === 'direct' && fiH.find((h) => h.id === 2).kind === 'tunnel', JSON.stringify(fiH.map((h) => [h.id, h.kind])))
check('panel_read: "match" also catches a host that only mentions the old address', SV.hostsOfCountry(hostsX, 'FI', '1.2.3.4').length === 3)
const red = SV.redact({ tag: 'x', port: 443, settings: { clients: [{ id: 'u1' }, { id: 'u2' }] }, streamSettings: { realitySettings: { privateKey: 'AAA', publicKey: 'BBB', shortIds: ['ab'] }, tlsSettings: { certificates: [{ keyFile: '/k', key: 'secret' }] } }, password: 'p' })
check('panel_read: secrets are hidden, users are never listed, the public key stays', red.settings.clients === '‹2 entries hidden›' && red.streamSettings.realitySettings.privateKey === '‹hidden›' && red.streamSettings.realitySettings.publicKey === 'BBB' && red.password === '‹hidden›' && red.port === 443 && JSON.stringify(red).indexOf('AAA') < 0 && JSON.stringify(red).indexOf('secret') < 0, JSON.stringify(red))
const pr0 = await run('panel_read', { country: 'FI' })
check('panel_read: without a reachable panel it reports per panel, no crash, nothing written', Array.isArray(pr0.panels) && pr0.country === 'FI')
const nowT = Math.floor(Date.now() / 1000)
await db.run(sql`DELETE FROM expenses`)
for (const [amount, d, kind] of [[8940000, 'سرورهای VPN آلمان و هلند', 'server'], [4500000, 'ترافیک 10TB', 'purchase'], [4500000, 'ترافیک 10TB', 'purchase'], [980000, 'سرور ایران', 'server'], [2000000, 'برداشت شریک', 'dividend']]) await db.run(sql`INSERT INTO expenses (amount, description, created_at, admin_id, kind) VALUES (${amount}, ${d}, ${nowT - 86400}, '1', ${kind})`)
const ex = await run('expenses')
const exm = Object.values(ex.months)[0]
check('expenses: the books are summed per month and kind; partner withdrawals are not a cost', exm.total === 18920000 && exm.by_kind.server === 9920000 && exm.by_kind.purchase === 9000000 && exm.dividends_not_counted === 2000000, JSON.stringify(exm))
check('expenses: the biggest items are grouped (same description added up, numbers ignored)', exm.biggest_items[0].amount === 9000000 && /ترافیک/.test(exm.biggest_items[0].item), JSON.stringify(exm.biggest_items[0]))
await db.run(sql`DELETE FROM expenses`)
check('expenses: an empty period says so', !!(await run('expenses')).empty)
const cs = await run('costs', { eur_rate: 100000 })
check('costs: VPN servers €29.80 + the Iranian server 980,000 + 30 TB of traffic at 450 toman/GB = the monthly cost and the cost per GB', cs.monthly_toman.vpn_servers_eur === 2980000 && cs.monthly_toman.iran_server === 980000 && cs.monthly_toman.traffic === 13500000 && cs.monthly_toman.total === 17460000 && cs.cost_per_gb.new === 582 && cs.cost_per_gb.parts.traffic === 450, JSON.stringify(cs.monthly_toman) + JSON.stringify(cs.cost_per_gb))
check('costs: 900 active users, 300 at peak: GB and cost per user, load per server', cs.people_and_load.gb_per_active_user === 33.3 && cs.people_and_load.cost_per_active_user_toman === 19400 && cs.people_and_load.users_online_per_vpn_server_at_peak === 60 && cs.people_and_load.average_mbps_all_servers === 93, JSON.stringify(cs.people_and_load))
check('costs: a margin for every plan and partner tier, platinum is the lowest', cs.margin_pct_by_plan_and_tier.length === 8 && cs.margin_pct_by_plan_and_tier.every((r) => r.partner_30pct < r.partner_10pct && r.partner_10pct < r.customer))
check('costs: a preview writes nothing', (await db.get(sql`SELECT value FROM kv WHERE key = 'events:cost_gb'`)) == null)
const ca = await run('costs', { eur_rate: 100000, apply: true })
check('costs: apply stores it', ca.applied === 'events:cost_gb = 582' && (await db.get(sql`SELECT value FROM kv WHERE key = 'events:cost_gb'`)).value === '582')
check('costs: without a rate it asks for one', (await run('costs', {})).error.includes('eur_rate'))
const hp = await run('help_articles')
check('help_articles: a preview writes nothing and lists the new articles', hp.preview_only && hp.new_rows === 17 && hp.too_long.length === 0)
await db.run(sql`DELETE FROM help`)
await db.run(sql`INSERT INTO help (name_os, Media_os, type_Media_os, category, Description_os) VALUES ('old', '', '', 'old', 'old text')`)
const ha = await run('help_articles', { apply: true })
check('help_articles: apply replaces the rows and keeps the old ones', ha.applied === 17 && (await db.all(sql`SELECT * FROM help`)).length === 17 && JSON.parse((await db.get(sql`SELECT value FROM kv WHERE key = 'help:backup'`)).value)[0].name_os === 'old')
check('help_articles: the apps are HAPP, V2raytun and Streisand, no v2rayNG or Hiddify', (await db.all(sql`SELECT Description_os FROM help`)).every((r) => !/v2rayNG|Hiddify/i.test(r.Description_os)) && (await db.get(sql`SELECT COUNT(*) AS n FROM help WHERE Description_os LIKE '%HAPP%'`)).n > 3)
check('help_articles: restore puts the old rows back', (await run('help_articles', { restore: true })).restored === 1 && (await db.get(sql`SELECT name_os FROM help`)).name_os === 'old')
const n = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? n(d + '/' + e.name) : [e.name]))
check('the app stays under the 100-module limit with room to spare', n(new URL('../tgcloud', import.meta.url).pathname).length <= 96, String(n(new URL('../tgcloud', import.meta.url).pathname).length))
console.log(fails ? `${fails} FAILED` : 'ALL PASSED')
process.exit(fails ? 1 : 0)

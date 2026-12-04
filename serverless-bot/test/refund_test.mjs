// «💸 عودت وجه» (card refund): customer request → admin approve (service removed once) → «واریز کردم» → stats and referral revenue go down; reject; custom amount.
//   node --no-warnings --import ./register.mjs refund_test.mjs <export dir>   (an EMPTY folder works)
import { seed } from './seed.mjs'
import { db, calls } from 'sdk'
import { sql } from 'sdk/db'

let fails = 0
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' ' + extra}`); if (!ok) fails++ }

const { parseCard, refundDeps, refundRoutes, refundAdminRoutes } = await import('../tgcloud/lib/routes/refund.js')
// a valid card: complete 603799123456789 with its Luhn digit
const luhnDigit = (p) => { for (let d = 0; d < 10; d++) { const n = p + d; let s = 0; for (let i = 0; i < n.length; i++) { let x = +n[n.length - 1 - i]; if (i % 2) { x *= 2; if (x > 9) x -= 9 } s += x } if (s % 10 === 0) return n } }
const CARD = luhnDigit('603799123456789')
const fa = (s) => s.replace(/\d/g, (d) => '۰۱۲۳۴۵۶۷۸۹'[d])
// a valid Sheba: compute the check digits for IR + 22 digits of account
const bban = '0170000000123456789012'
const ck = (98n - (BigInt((bban + '1827' + '00')) % 97n)).toString().padStart(2, '0')
const SHEBA = 'IR' + ck + bban
check('a valid card (Persian digits, dashes) is read', parseCard(fa(CARD.replace(/(\d{4})(?=\d)/g, '$1-'))) === CARD)
check('a card with a wrong digit is refused', parseCard(CARD.slice(0, 15) + ((+CARD[15] + 1) % 10)) === '')
check('a valid Sheba (with spaces, lower-case ir) is read', parseCard(SHEBA.toLowerCase().replace(/(.{4})/g, '$1 ')) === SHEBA, parseCard(SHEBA))
check('a Sheba with a wrong check is refused', parseCard('IR' + ((+ck + 1) % 100).toString().padStart(2, '0') + bban) === '')
check('random text is refused', parseCard('سلام 1234') === '')

await seed(process.argv[2])
const ADMIN = '5550001', SUPPORT = '5550002', CUST = '9300', D = 86400, NOW = Math.floor(Date.now() / 1000)
await db.run(sql`INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES ('cron:off', '1', 0)`)
for (const [id, rule] of [[ADMIN, 'administrator'], [SUPPORT, 'support']]) await db.run(sql`INSERT OR REPLACE INTO admin (id_admin, rule) VALUES (${id}, ${rule})`)
for (const id of [ADMIN, SUPPORT, CUST]) await db.run(sql`INSERT OR IGNORE INTO user (id, step, User_Status, agent, Balance, lang, username) VALUES (${id}, 'home', 'Active', 'f', '0', 'fa', 'none')`)
const inv = (id, price) => db.run(sql`INSERT OR REPLACE INTO invoice (id_invoice, id_user, username, Service_location, name_product, price_product, Volume, Service_time, Status, time_sell) VALUES (${id}, ${CUST}, ${'svc_' + id}, 'Germany', 'یک ماهه ۵۰ گیگ', ${price}, '50', '30', 'active', ${String(NOW - 15 * D)})`)
await inv('inv1', '300000'); await inv('inv2', '200000'); await inv('inv3', '150000'); await inv('free1', '0')
// a referral link this customer came from
await db.run(sql`INSERT INTO referral_links (id, name, platform, code, price, pays_commission, commission_percent, active, created_at) VALUES (77, 'test ad', 'telegram', 'ad_test', 0, 1, 20, 1, 0)`)
await db.run(sql`INSERT INTO referral_signups (link_id, user_id, created_at) VALUES (77, ${CUST}, 0)`)

let removed = []
refundDeps.dataUser = async () => ({ status: 'active', expire: NOW + 15 * D, data_limit: 50 * 1024 ** 3, used_traffic: 10 * 1024 ** 3 })
refundDeps.removeUser = async (loc, u) => { removed.push(u); return { status: 'successful', msg: 'User successfully deleted' } }

const P = () => new Proxy(function () {}, { get: (t, k) => (k === Symbol.toPrimitive || k === 'toJSON' || k === 'toString' ? () => '' : P()) })
let uid = 1
const userRow = async (id) => db.get(sql`SELECT * FROM user WHERE id = ${id}`)
const run = async (from, c, rule = null) => {
  c.user = await userRow(from); c.T = P(); c.from_id = from; c.adminRow = rule ? { rule } : null; c.setting = {}; c.topics = {}
  for (const r of [...refundRoutes, ...(rule ? refundAdminRoutes : [])]) if (await r(c)) return true
  return false
}
const msg = (from, text, rule) => { uid++; return run(from, { text, datain: '', message_id: uid, callback_query_id: 0 }, rule) }
const cb = (from, data, rule) => { uid++; return run(from, { text: '', datain: data, message_id: 900 + uid, callback_query_id: 'q' + uid }, rule) }
const sent = (chat, re) => calls.some(([m, p]) => /sendmessage|editmessagetext/i.test(m) && String(p.chat_id) === String(chat) && re.test(String(p.text)))
const alerted = (re) => calls.some(([m, p]) => /answercallbackquery/i.test(m) && re.test(String(p.text)))
const stepOf = async (id) => (await userRow(id)).step
const row = (id) => db.get(sql`SELECT * FROM refund_request WHERE id = ${id}`)

// ---- customer
calls.length = 0
await cb(CUST, 'refundreq_free1')
check('a free service has no refund', alerted(/پرداختی ثبت نشده/) && (await stepOf(CUST)) === 'home')
await cb(CUST, 'refundreq_inv1')
check('the button asks for the reason', (await stepOf(CUST)) === 'refund_reason' && sent(CUST, /چرا می‌خواهید/))
await msg(CUST, 'وصل نمیشه اصلا')
check('then asks for the card', (await stepOf(CUST)) === 'refund_card')
calls.length = 0
await msg(CUST, '1234 5678')
check('a wrong card is refused and asked again', (await stepOf(CUST)) === 'refund_card' && sent(CUST, /درست نیست/))
await msg(CUST, fa(CARD))
check('a good card (Persian digits) asks for the holder', (await stepOf(CUST)) === 'refund_name')
calls.length = 0
await msg(CUST, 'علی رضایی')
check('the customer sees the card and that the service will be removed', sent(CUST, new RegExp(CARD.slice(0, 4) + '-')) && sent(CUST, /سرویس حذف می‌شود/))
check('nothing reached the admins before the confirmation', !sent(ADMIN, /عودت وجه #/))
calls.length = 0
await cb(CUST, 'refundgo')
const r1 = await db.get(sql`SELECT * FROM refund_request WHERE id_invoice = 'inv1'`)
check('the request is stored as waiting with the card and holder', r1?.status === 'waiting' && r1.card === CARD && r1.holder === 'علی رضایی' && r1.reason === 'وصل نمیشه اصلا', JSON.stringify(r1))
check('the suggestion is the unused share: half the days left of 300,000 → 150,000', r1?.suggested === 150000, String(r1?.suggested))
check('the main admin got it with the card; the support admin did not', sent(ADMIN, /عودت وجه #/) && sent(ADMIN, new RegExp(CARD.slice(0, 4))) && !sent(SUPPORT, /عودت وجه #/))
check('the customer is told it was registered and the service stays on', sent(CUST, /ثبت شد/) && removed.length === 0)
calls.length = 0
await cb(CUST, 'refundreq_inv1')
check('a second request for the same service is refused while one waits', alerted(/در حال بررسی/))

// ---- admin
calls.length = 0
await cb(SUPPORT, `rfa_${r1.id}_150000`, 'support')
check('a support admin cannot decide', alerted(/فقط ادمین اصلی/) && (await row(r1.id)).status === 'waiting')
await cb(ADMIN, `rfa_${r1.id}_150000`, 'administrator')
check('«approve» first asks to confirm (nothing removed yet)', removed.length === 0 && sent(ADMIN, /حذف<\/b> می‌شود/))
await cb(ADMIN, `rfy_${r1.id}_150000`, 'administrator')
let a = await row(r1.id)
check('confirm: the service is removed once, the request is approved for 150,000', removed.length === 1 && removed[0] === 'svc_inv1' && a.status === 'approved' && a.amount === 150000, JSON.stringify({ removed, a }))
check('the invoice is marked removedbyadmin', (await db.get(sql`SELECT Status FROM invoice WHERE id_invoice = 'inv1'`)).Status === 'removedbyadmin')
check('the customer is told the amount and only the last 4 digits', sent(CUST, /150,000/) && sent(CUST, new RegExp('…' + CARD.slice(-4))) && !calls.some(([, p]) => String(p.chat_id) === CUST && String(p.text).includes(CARD)))
await cb(ADMIN, `rfy_${r1.id}_150000`, 'administrator')
check('a double tap does not remove or approve again', removed.length === 1 && alerted(/قبلاً بررسی/))
const refRevenue = async () => (await (await import('../tgcloud/lib/panelapi/referrals.js')).overview()).links.find((l) => l.id === 77)
const before = await refRevenue()
check('the referral link revenue already excludes the approved refund (650,000 sold − 150,000)', before?.revenue === 650000 - 150000 && before.refunded === 150000, JSON.stringify(before && { revenue: before.revenue, refunded: before.refunded }))
const { statsCollect } = await import('../tgcloud/lib/panelapi/stats.js')
const s0 = await statsCollect(NOW - D, NOW + D)
calls.length = 0
await cb(ADMIN, `rfp_${r1.id}`, 'administrator')
a = await row(r1.id)
check('«واریز کردم»: paid, and the full card is no longer stored', a.status === 'paid' && a.paid_at > 0 && a.card === '…' + CARD.slice(-4), JSON.stringify(a))
check('the customer is told it was paid', sent(CUST, /واریز شد/))
const s1 = await statsCollect(NOW - D, NOW + D)
check('the stats count the card refund and net sales go down by it', s1.card_out === 1 && s1.card_out_sum === 150000 && s0.net_sales - s1.net_sales === 150000, JSON.stringify({ c: s1.card_out, s: s1.card_out_sum, n0: s0.net_sales, n1: s1.net_sales }))
await cb(ADMIN, `rfp_${r1.id}`, 'administrator')
check('a second «paid» tap changes nothing', alerted(/قبلاً واریز/))

// ---- reject
await cb(CUST, 'refundreq_inv2'); await msg(CUST, 'دیگه لازم ندارم'); await msg(CUST, SHEBA); await msg(CUST, 'مریم احمدی'); await cb(CUST, 'refundgo')
const r2 = await db.get(sql`SELECT * FROM refund_request WHERE id_invoice = 'inv2'`)
check('a Sheba request is stored', r2?.card === SHEBA && r2.status === 'waiting')
await cb(ADMIN, `rfr_${r2.id}`, 'administrator')
check('reject asks for the reason', (await stepOf(ADMIN)) === 'refund_rej')
calls.length = 0
await msg(ADMIN, 'بیش از ۷ روز از خرید گذشته', 'administrator')
const b2 = await row(r2.id)
check('rejected: the customer gets the reason, the service is not touched, the Sheba is masked', b2.status === 'rejected' && sent(CUST, /بیش از ۷ روز/) && removed.length === 1 && b2.card === '…' + SHEBA.slice(-4))

// ---- custom amount
await cb(CUST, 'refundreq_inv3'); await msg(CUST, 'سرعت پایین است'); await msg(CUST, CARD); await msg(CUST, 'Ali Rezaei'); await cb(CUST, 'refundgo')
const r3 = await db.get(sql`SELECT * FROM refund_request WHERE id_invoice = 'inv3'`)
await cb(ADMIN, `rfm_${r3.id}`, 'administrator')
calls.length = 0
await msg(ADMIN, '۸۵,۰۰۰', 'administrator')
check('a custom amount (Persian digits, comma) asks to confirm that amount', calls.some(([, p]) => /rfy_\d+_85000/.test(JSON.stringify(p.reply_markup ?? ''))))
refundDeps.removeUser = async () => ({ status: 'Unsuccessful', msg: 'panel down' })
calls.length = 0
await cb(ADMIN, `rfy_${r3.id}_85000`, 'administrator')
check('if the panel cannot remove the service nothing changes (still waiting, customer not told)', (await row(r3.id)).status === 'waiting' && sent(ADMIN, /حذف نشد/) && !sent(CUST, /تأیید شد/))

console.log(fails ? `\n${fails} FAILED` : '\nall passed')
process.exit(fails ? 1 : 0)

// Card refund («💸 عودت وجه»): the customer asks from the service page (reason → card or Sheba → holder → confirm); the administrators get the
// request with a suggested amount (the unused share of what was paid for the current period). An administrator approves an amount (the service is
// removed from the panel, the invoice becomes removedbyadmin), pays it by hand, then taps «واریز کردم» (the customer is told; the card is masked).
// Every step is guarded by the row's status, so a double tap or a second administrator never removes, refunds or notifies twice.
// Paid refunds come off the money stats (stats.js) and off the revenue of the referral links (referrals.js).
import { one, all, run, sql, kvGet, kvSet, kvDel } from '../db.js'
import { sendmessage, Editmessagetext, telegram } from '../tg.js'
import { dataUser, removeUser } from '../panel.js'
import { numberFormat, J } from '../php.js'

// local copies of bot.js step()/tehranDate(): importing bot.js here would be an import cycle (bot → routes → refund → bot)
async function step(c, st, id = c.from_id) { await run(sql`UPDATE user SET step = ${st} WHERE id = ${id}`); if (id === c.from_id && c.user) c.user.step = st }
function tehranDate(ts = Math.floor(Date.now() / 1000)) { const d = new Date((ts + 12600) * 1000), p = (n) => String(n).padStart(2, '0'); return `${d.getUTCFullYear()}/${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}` }

/** the panel calls, replaceable by the tests */
export const refundDeps = { dataUser, removeUser }

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const nf = (v) => numberFormat(Math.max(0, Math.trunc(Number(v) || 0)))
const now = () => Math.floor(Date.now() / 1000)
const alert = (c, text) => telegram('answerCallbackQuery', { callback_query_id: c.callback_query_id, text, show_alert: true, cache_time: 3 })
const report = (c, text) => (String(c.setting?.Channel_Report ?? '').length > 0 ? telegram('sendmessage', { chat_id: c.setting.Channel_Report, message_thread_id: c.topics?.otherreport, text, parse_mode: 'HTML' }) : null)
const isBoss = (c) => c.adminRow?.rule === 'administrator'
const draftKey = (uid) => 'refund:draft:' + uid
const adminKey = (uid) => 'refund:admin:' + uid
const getDraft = async (uid) => { try { return JSON.parse((await kvGet(draftKey(uid))) || '{}') } catch { return {} } }
const byId = (id) => one(sql`SELECT * FROM refund_request WHERE id = ${Number(id) || 0}`)

export const R = {
  btn: '💸 عودت وجه',
  off: 'عودت وجه در حال حاضر فعال نیست؛ از «پشتیبانی» پیام بدهید.',
  notYours: 'این سرویس پیدا نشد.',
  test: 'سرویس تست هزینه‌ای نداشته و عودت وجه ندارد.',
  free: 'برای این سرویس پرداختی ثبت نشده و عودت وجه ندارد.',
  dead: 'این سرویس فعال نیست (تمام‌شده یا حذف‌شده) و چیزی برای عودت نمانده است.',
  pending: 'برای این سرویس یک درخواست عودت وجه در حال بررسی است. نتیجه را همین‌جا خبر می‌دهیم.',
  askReason: '💸 <b>عودت وجه</b>\n\nلطفاً بنویسید چرا می‌خواهید وجه برگردد.\n\n<blockquote>اگر مشکل اتصال دارید، معمولاً پشتیبانی همان روز درستش می‌کند. اگر بخواهید، از «پشتیبانی» پیام بدهید.</blockquote>',
  shortReason: 'لطفاً دلیل را کمی کامل‌تر بنویسید (حداقل چند کلمه).',
  askCard: 'شماره <b>کارت</b> (۱۶ رقم) یا شماره <b>شبا</b> (با IR) که وجه به آن واریز شود را بفرستید.\nکارت یا حساب باید به نام خودتان باشد.',
  badCard: '❗️ این شماره درست نیست. شماره کارت ۱۶ رقمی یا شبای کامل (IR و ۲۴ رقم) را بفرستید.',
  askName: 'نام و نام خانوادگی <b>صاحب کارت/حساب</b> را بفرستید.',
  badName: '❗️ نام را درست بفرستید (فقط حروف، ۳ تا ۶۰ حرف).',
  confirm: (d) => `لطفاً بررسی کنید:\n\nسرویس: <code>${esc(d.username)}</code>\n${d.card.startsWith('IR') ? 'شبا' : 'کارت'}: <code>${esc(fmtCard(d.card))}</code>\nبه نام: ${esc(d.holder)}\n\nبعد از تأیید پشتیبانی، <b>سرویس حذف می‌شود</b> و سهم استفاده‌نشده‌ی آن (روز و حجم باقی‌مانده) به همین ${d.card.startsWith('IR') ? 'حساب' : 'کارت'} واریز می‌شود. تا آن موقع سرویس شما فعال می‌ماند.`,
  send: '✅ ثبت درخواست',
  cancel: '❌ انصراف',
  canceled: 'درخواست عودت وجه لغو شد.',
  sent: '✅ درخواست عودت وجه ثبت شد. نتیجه را همین‌جا به شما خبر می‌دهیم.\nتا آن موقع سرویس شما فعال است.',
  approved: (u, amount, card) => `✅ درخواست عودت وجه شما تأیید شد.\n\nسرویس <code>${esc(u)}</code> حذف شد و مبلغ <b>${nf(amount)} تومان</b> به ${esc(card)} واریز می‌شود. بعد از واریز همین‌جا خبر می‌دهیم.`,
  paid: (amount, card) => `💳 مبلغ <b>${nf(amount)} تومان</b> به ${esc(card)} واریز شد.\nممنون که با ما بودید.`,
  rejected: (u, why) => `درخواست عودت وجه سرویس <code>${esc(u)}</code> تأیید نشد.\n\nدلیل: ${esc(why)}\n\nسرویس شما فعال است. اگر سؤالی دارید از «پشتیبانی» پیام بدهید.`,
}

// ---- card / Sheba
const DIGITS = { '۰': 0, '۱': 1, '۲': 2, '۳': 3, '۴': 4, '۵': 5, '۶': 6, '۷': 7, '۸': 8, '۹': 9, '٠': 0, '١': 1, '٢': 2, '٣': 3, '٤': 4, '٥': 5, '٦': 6, '٧': 7, '٨': 8, '٩': 9 }
export const latinDigits = (s) => String(s ?? '').replace(/[۰-۹٠-٩]/g, (d) => String(DIGITS[d]))
const luhn = (n) => { let s = 0; for (let i = 0; i < n.length; i++) { let d = +n[n.length - 1 - i]; if (i % 2) { d *= 2; if (d > 9) d -= 9 } s += d } return s % 10 === 0 }
const ibanOk = (iban) => { const r = iban.slice(4) + iban.slice(0, 4); const num = r.replace(/[A-Z]/g, (ch) => String(ch.charCodeAt(0) - 55)); let m = 0; for (const ch of num) m = (m * 10 + +ch) % 97; return m === 1 }
/** a typed card or Sheba → '6037991234567890' | 'IR…' | '' (invalid) */
export function parseCard(text) {
  const s = latinDigits(text).toUpperCase().replace(/[\s\-_.‌]/g, '')
  if (/^\d{16}$/.test(s)) return luhn(s) ? s : ''
  const ir = /^(IR)?(\d{24})$/.exec(s)
  if (ir && ibanOk('IR' + ir[2])) return 'IR' + ir[2]
  return ''
}
export const fmtCard = (c) => (String(c).startsWith('IR') ? String(c).replace(/(.{4})/g, '$1 ').trim() : String(c).replace(/(\d{4})(?=\d)/g, '$1-'))
const last4 = (c) => String(c ?? '').slice(-4)
const masked = (c) => (String(c).startsWith('IR') ? 'شبای ' : 'کارت ') + '…' + last4(c)

// ---- the suggested amount: the unused share of what was paid for the current period
async function suggest(inv, d) {
  const ext = await one(sql`SELECT id, price FROM service_other WHERE username = ${inv.username} AND type = 'extend_user' AND LOWER(status) = 'paid' ORDER BY id DESC LIMIT 1`)
  const base = ext ? Number(ext.price) || 0 : Number(inv.price_product) || 0
  const extras = Number((await one(sql`SELECT COALESCE(SUM(CAST(price AS INTEGER)),0) AS s FROM service_other WHERE username = ${inv.username} AND LOWER(status) = 'paid'
    AND type NOT IN ('extend_user', 'change_location', 'extend_user_by_admin') AND id > ${ext ? Number(ext.id) : 0}`))?.s) || 0
  const paid = base + extras
  if (!d || d.status === 'on_hold') return { paid, fraction: 1, amount: Math.floor(paid / 1000) * 1000 }
  const fr = []
  const days = Number(inv.Service_time) || 0
  if (d.expire && days > 0) fr.push((Number(d.expire) - now()) / (days * 86400))
  const lim = Number(d.data_limit) || 0
  if (lim > 0) fr.push((lim - (Number(d.used_traffic) || 0)) / lim)
  const fraction = fr.length ? Math.max(0, Math.min(1, ...fr)) : 0
  return { paid, fraction, amount: Math.floor((paid * fraction) / 1000) * 1000 }
}
const gb = (b) => (Math.round((Number(b) || 0) / 1024 ** 3 * 10) / 10).toLocaleString('en-US')

async function adminCard(r, extra = '') {
  const u = (await one(sql`SELECT username, affiliates FROM user WHERE id = ${r.id_user}`)) || {}
  const inv = (await one(sql`SELECT * FROM invoice WHERE id_invoice = ${r.id_invoice}`)) || {}
  const lines = [`💸 <b>درخواست عودت وجه #${r.id}</b>`, '',
    `👤 کاربر: <code>${esc(r.id_user)}</code>${u.username && u.username !== 'none' ? ' @' + esc(u.username) : ''}`,
    `📦 سرویس: <code>${esc(r.username)}</code> — ${esc(inv.name_product)} (${esc(inv.Service_location)})`,
    `💰 مبلغ پیشنهادی (سهم استفاده‌نشده): <b>${nf(r.suggested)} تومان</b>`,
    r.note ? `📊 ${esc(r.note)}` : null,
    `📝 دلیل: ${esc(r.reason)}`,
    `💳 ${String(r.card).startsWith('IR') ? 'شبا' : 'کارت'}: <code>${esc(fmtCard(r.card))}</code>`,
    `🪪 به نام: ${esc(r.holder)}`,
    u.affiliates && String(u.affiliates) !== '0' ? `🔗 معرف: <code>${esc(u.affiliates)}</code> (اگر پورسانت این خرید به او داده شده، از «مدیریت کاربر» کم کنید)` : null]
  return lines.filter((x) => x !== null).join('\n') + (extra ? '\n\n' + extra : '')
}
const waitingKb = (r) => J({ inline_keyboard: [
  [{ text: `✅ تأیید ${nf(r.suggested)} تومان`, callback_data: `rfa_${r.id}_${Number(r.suggested) || 0}` }, { text: '✏️ مبلغ دیگر', callback_data: `rfm_${r.id}` }],
  [{ text: '❌ رد درخواست', callback_data: `rfr_${r.id}` }]] })
const sureKb = (r, amount) => J({ inline_keyboard: [[{ text: `بله، سرویس حذف و ${nf(amount)} تومان تأیید شود`, callback_data: `rfy_${r.id}_${amount}` }], [{ text: 'برگشت', callback_data: `rfb_${r.id}` }]] })
const paidKb = (r) => J({ inline_keyboard: [[{ text: '💳 واریز کردم', callback_data: `rfp_${r.id}` }]] })

async function administrators() { return (await all(sql`SELECT id_admin FROM admin WHERE rule = 'administrator'`)).map((x) => String(x.id_admin)) }

// ---- customer
export const refundRoutes = [
  async (c) => {
    const m = /^refundreq_(\w+)$/.exec(c.datain)
    if (!m) return false
    if ((await kvGet('refund:off')) === '1') { await alert(c, R.off); return true }
    const inv = await one(sql`SELECT * FROM invoice WHERE id_invoice = ${m[1]}`)
    if (!inv || String(inv.id_user) !== String(c.from_id)) { await alert(c, R.notYours); return true }
    if (/تست/.test(String(inv.name_product ?? '')) || inv.name_product === c.T?.common?.labels?.testService1) { await alert(c, R.test); return true }
    if (!(Number(inv.price_product) > 0)) { await alert(c, R.free); return true }
    if (['removedbyadmin', 'removeTime', 'removebyuser', 'disablebyadmin'].includes(String(inv.Status))) { await alert(c, R.dead); return true }
    if (await one(sql`SELECT id FROM refund_request WHERE id_invoice = ${inv.id_invoice} AND status IN ('waiting', 'approving', 'approved')`)) { await alert(c, R.pending); return true }
    await kvSet(draftKey(c.from_id), JSON.stringify({ inv: inv.id_invoice, username: inv.username }))
    await sendmessage(c.from_id, R.askReason, J({ inline_keyboard: [[{ text: R.cancel, callback_data: 'refundno' }]] }), 'HTML')
    await step(c, 'refund_reason')
    return true
  },
  async (c) => {
    if (c.datain !== 'refundno') return false
    await kvDel(draftKey(c.from_id))
    await step(c, 'home')
    await Editmessagetext(c.from_id, c.message_id, R.canceled, null)
    return true
  },
  async (c) => {
    if (c.datain !== '' || !['refund_reason', 'refund_card', 'refund_name'].includes(c.user?.step)) return false
    const cancelKb = J({ inline_keyboard: [[{ text: R.cancel, callback_data: 'refundno' }]] })
    const d = await getDraft(c.from_id)
    if (!d.inv) { await step(c, 'home'); return false }
    const text = String(c.text ?? '').trim()
    if (c.user.step === 'refund_reason') {
      if ([...text].length < 4) { await sendmessage(c.from_id, R.shortReason, cancelKb, 'HTML'); return true }
      d.reason = [...text].slice(0, 500).join('')
      await kvSet(draftKey(c.from_id), JSON.stringify(d))
      await sendmessage(c.from_id, R.askCard, cancelKb, 'HTML')
      await step(c, 'refund_card')
      return true
    }
    if (c.user.step === 'refund_card') {
      const card = parseCard(text)
      if (!card) { await sendmessage(c.from_id, R.badCard, cancelKb, 'HTML'); return true }
      d.card = card
      await kvSet(draftKey(c.from_id), JSON.stringify(d))
      await sendmessage(c.from_id, R.askName, cancelKb, 'HTML')
      await step(c, 'refund_name')
      return true
    }
    const name = text.replace(/\s+/g, ' ')
    if (!/^[\p{L}\s‌.]{3,60}$/u.test(name)) { await sendmessage(c.from_id, R.badName, cancelKb, 'HTML'); return true }
    d.holder = name
    await kvSet(draftKey(c.from_id), JSON.stringify(d))
    await step(c, 'home')
    await sendmessage(c.from_id, R.confirm(d), J({ inline_keyboard: [[{ text: R.send, callback_data: 'refundgo' }], [{ text: R.cancel, callback_data: 'refundno' }]] }), 'HTML')
    return true
  },
  async (c) => {
    if (c.datain !== 'refundgo') return false
    const d = await getDraft(c.from_id)
    if (!d.inv || !d.card || !d.holder) { await alert(c, R.canceled); return true }
    const inv = await one(sql`SELECT * FROM invoice WHERE id_invoice = ${d.inv}`)
    if (!inv || String(inv.id_user) !== String(c.from_id)) { await alert(c, R.notYours); return true }
    if (await one(sql`SELECT id FROM refund_request WHERE id_invoice = ${inv.id_invoice} AND status IN ('waiting', 'approving', 'approved')`)) { await alert(c, R.pending); return true }
    let info = null
    try { info = await refundDeps.dataUser(inv.Service_location, inv.username, c.domain) } catch { info = null }
    const s = await suggest(inv, info && info.status && info.status !== 'Unsuccessful' ? info : null)
    const note = info && info.status && info.status !== 'Unsuccessful'
      ? `وضعیت: ${esc(info.status)} · پرداخت این دوره: ${nf(s.paid)} تومان · مانده: ${Math.round(s.fraction * 100)}٪` + (info.expire ? ` · ${Math.max(0, Math.round((Number(info.expire) - now()) / 86400))} روز` : '') + (Number(info.data_limit) > 0 ? ` · ${gb(Number(info.data_limit) - (Number(info.used_traffic) || 0))} از ${gb(info.data_limit)} گیگ` : '')
      : `وضعیت از پنل خوانده نشد · پرداخت این دوره: ${nf(s.paid)} تومان`
    const res = await run(sql`INSERT INTO refund_request (id_user, id_invoice, username, suggested, amount, card, holder, reason, status, note, created_at)
      VALUES (${String(c.from_id)}, ${inv.id_invoice}, ${inv.username}, ${s.amount}, 0, ${d.card}, ${d.holder}, ${d.reason ?? ''}, 'waiting', ${note}, ${now()})`)
    const id = Number(res?.lastInsertRowid ?? 0) || Number((await one(sql`SELECT MAX(id) AS id FROM refund_request WHERE id_user = ${String(c.from_id)}`))?.id)
    await kvDel(draftKey(c.from_id))
    const r = await byId(id)
    for (const a of await administrators()) await sendmessage(a, await adminCard(r), waitingKb(r), 'HTML')
    await Editmessagetext(c.from_id, c.message_id, R.sent, null)
    return true
  },
]

// ---- administrators
async function decide(c, id, amount) {
  // one administrator, once: waiting → approving (the row lock), then the service goes, then approved
  const r = await byId(id)
  if (!r) { await alert(c, 'درخواست پیدا نشد.'); return }
  const lock = await run(sql`UPDATE refund_request SET status = 'approving', admin_id = ${String(c.from_id)} WHERE id = ${r.id} AND status = 'waiting'`)
  if (Number(lock?.rowsAffected ?? 0) !== 1) { await alert(c, 'این درخواست قبلاً بررسی شده است.'); return }
  const inv = (await one(sql`SELECT * FROM invoice WHERE id_invoice = ${r.id_invoice}`)) || {}
  let rm
  try { rm = await refundDeps.removeUser(inv.Service_location, r.username) } catch (e) { rm = { status: 'Unsuccessful', msg: String(e?.message ?? e) } }
  const gone = rm?.status === 'successful' || /not found/i.test(String(rm?.msg ?? ''))
  if (!gone) {
    await run(sql`UPDATE refund_request SET status = 'waiting', admin_id = NULL WHERE id = ${r.id}`)
    await sendmessage(c.from_id, `❗️ سرویس <code>${esc(r.username)}</code> از پنل حذف نشد (${esc(rm?.msg)}). چیزی تغییر نکرد؛ دوباره امتحان کنید.`, null, 'HTML')
    return
  }
  await run(sql`UPDATE invoice SET Status = 'removedbyadmin' WHERE id_invoice = ${r.id_invoice}`)
  await run(sql`UPDATE refund_request SET status = 'approved', amount = ${amount}, decided_at = ${now()} WHERE id = ${r.id}`)
  const r2 = await byId(r.id)
  await Editmessagetext(c.from_id, c.message_id, await adminCard(r2, `✅ تأیید شد: <b>${nf(amount)} تومان</b> — سرویس حذف شد.\nمبلغ را به کارت بالا واریز کنید و بعد «واریز کردم» را بزنید.`), paidKb(r2))
  await sendmessage(r.id_user, R.approved(r.username, amount, masked(r.card)), null, 'HTML')
  await report(c, `💸 عودت وجه #${r.id} تأیید شد\nادمین: <code>${esc(c.from_id)}</code> · کاربر: <code>${esc(r.id_user)}</code> · سرویس: <code>${esc(r.username)}</code> · مبلغ: ${nf(amount)} تومان · ${tehranDate()}`)
}

export const refundAdminRoutes = [
  async (c) => {
    const m = /^rf([abmrpy])_(\d+)(?:_(\d+))?$/.exec(c.datain)
    if (!m) return false
    if (!isBoss(c)) { await alert(c, 'فقط ادمین اصلی می‌تواند عودت وجه را بررسی کند.'); return true }
    const [, act, id, amt] = m
    const r = await byId(id)
    if (!r) { await alert(c, 'درخواست پیدا نشد.'); return true }
    if (act === 'p') {
      const done = await run(sql`UPDATE refund_request SET status = 'paid', paid_at = ${now()}, card = ${'…' + last4(r.card)} WHERE id = ${r.id} AND status = 'approved'`)
      if (Number(done?.rowsAffected ?? 0) !== 1) { await alert(c, r.status === 'paid' ? 'قبلاً واریز ثبت شده است.' : 'این درخواست هنوز تأیید نشده است.'); return true }
      await Editmessagetext(c.from_id, c.message_id, `💸 <b>عودت وجه #${r.id}</b>\n\n✅ واریز شد: <b>${nf(r.amount)} تومان</b> به ${esc(masked(r.card))} (${esc(r.holder)})\nکاربر: <code>${esc(r.id_user)}</code> · سرویس: <code>${esc(r.username)}</code>`, null)
      await sendmessage(r.id_user, R.paid(r.amount, masked(r.card)), null, 'HTML')
      await report(c, `💳 عودت وجه #${r.id} واریز شد: ${nf(r.amount)} تومان · کاربر <code>${esc(r.id_user)}</code> · ${tehranDate()}`)
      return true
    }
    if (r.status !== 'waiting') { await alert(c, 'این درخواست قبلاً بررسی شده است.'); return true }
    if (act === 'a') { await Editmessagetext(c.from_id, c.message_id, await adminCard(r, `⚠️ با تأیید، سرویس <code>${esc(r.username)}</code> از پنل <b>حذف</b> می‌شود و باید <b>${nf(amt)} تومان</b> واریز کنید.`), sureKb(r, Number(amt) || 0)); return true }
    if (act === 'b') { await Editmessagetext(c.from_id, c.message_id, await adminCard(r), waitingKb(r)); return true }
    if (act === 'y') {
      if (!(Number(amt) > 0)) { await alert(c, 'مبلغ باید بیشتر از صفر باشد. «مبلغ دیگر» را بزنید.'); return true }
      await decide(c, r.id, Number(amt))
      return true
    }
    await kvSet(adminKey(c.from_id), JSON.stringify({ id: r.id, msg: c.message_id }))
    if (act === 'm') { await sendmessage(c.from_id, `مبلغ عودت وجه #${r.id} را به تومان بفرستید (پیشنهادی: ${nf(r.suggested)}).`, null, 'HTML'); await step(c, 'refund_amt'); return true }
    await sendmessage(c.from_id, `دلیل رد درخواست #${r.id} را بنویسید (برای مشتری فرستاده می‌شود).`, null, 'HTML')
    await step(c, 'refund_rej')
    return true
  },
  async (c) => {
    if (c.datain !== '' || !['refund_amt', 'refund_rej'].includes(c.user?.step) || !isBoss(c)) return false
    let k
    try { k = JSON.parse((await kvGet(adminKey(c.from_id))) || '{}') } catch { k = {} }
    const r = k.id ? await byId(k.id) : null
    if (!r || r.status !== 'waiting') { await step(c, 'home'); await kvDel(adminKey(c.from_id)); await sendmessage(c.from_id, 'این درخواست دیگر در انتظار نیست.', null, 'HTML'); return true }
    const text = latinDigits(c.text).trim()
    if (c.user.step === 'refund_amt') {
      const amount = Number(text.replace(/[,،٬\s]/g, ''))
      if (!Number.isInteger(amount) || amount <= 0 || amount > 100_000_000) { await sendmessage(c.from_id, 'یک عدد به تومان بفرستید، مثلاً 85000', null, 'HTML'); return true }
      await step(c, 'home'); await kvDel(adminKey(c.from_id))
      await sendmessage(c.from_id, await adminCard(r, `⚠️ با تأیید، سرویس <code>${esc(r.username)}</code> از پنل <b>حذف</b> می‌شود و باید <b>${nf(amount)} تومان</b> واریز کنید.`), sureKb(r, amount), 'HTML')
      return true
    }
    const why = [...String(c.text ?? '').trim()].slice(0, 300).join('') // as typed (Persian digits kept)
    if ([...why].length < 3) { await sendmessage(c.from_id, 'دلیل را بنویسید.', null, 'HTML'); return true }
    const done = await run(sql`UPDATE refund_request SET status = 'rejected', admin_id = ${String(c.from_id)}, decided_at = ${now()}, note = ${'رد: ' + why}, card = ${'…' + last4(r.card)} WHERE id = ${r.id} AND status = 'waiting'`)
    await step(c, 'home'); await kvDel(adminKey(c.from_id))
    if (Number(done?.rowsAffected ?? 0) !== 1) { await sendmessage(c.from_id, 'این درخواست قبلاً بررسی شده است.', null, 'HTML'); return true }
    await sendmessage(r.id_user, R.rejected(r.username, why), null, 'HTML')
    if (k.msg) await Editmessagetext(c.from_id, k.msg, `💸 <b>عودت وجه #${r.id}</b>\n\n❌ رد شد: ${esc(text)}\nکاربر: <code>${esc(r.id_user)}</code> · سرویس: <code>${esc(r.username)}</code>`, null)
    await sendmessage(c.from_id, `❌ درخواست #${r.id} رد شد و به مشتری خبر داده شد.`, null, 'HTML')
    return true
  },
]

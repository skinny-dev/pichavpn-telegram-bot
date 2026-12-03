// «📝 ساخت پست» — the post composer INSIDE the bot (the Mini App Studio's twin for the chat), for the main administrator.
// The admin sends the message the way customers should see it (text, or a photo with a caption): premium emoji, bold, quotes and links are
// kept exactly (entities → Telegram HTML). Then buttons (catalog actions; a premium emoji at the start of a label becomes the button's icon,
// a colour per button), the audience (channel and/or every user of the bot), a preview, and «ارسال». The result is an ordinary Studio post
// (visible in the Mini App too) and goes out through publishNow: the same rules (lint), the same modes (sim / test / live), the same broadcast job.
import { one, run, sql, kvGet, kvSet, kvDel } from '../db.js'
import { sendmessage, telegram, deletemessage } from '../tg.js'
import { J } from '../php.js'
import { backAdmin, keyboardAdmin, COMPOSER_BTN } from './keyboards.js'
import { entitiesToHtml, esc, stripHtml } from '../tgfmt.js'
import { entitiesToTags } from '../emoji.js'
import { CTA, STYLES, lint, normalize, postsGet, postsSet, publishNow, settingsGet, deliver } from '../studio.js'
import { broadcastCancel } from '../broadcast.js'

export { COMPOSER_BTN }
// the user's step (bot.js has the same helper; importing it here would make an import cycle bot → routes → composer → bot)
const step = async (c, s) => { await run(sql`UPDATE user SET step = ${s} WHERE id = ${c.from_id}`); if (c.user) c.user.step = s }
const KEY = (id) => 'composer:' + id
const isBoss = (c) => c.adminRow?.rule === 'administrator'
const ack = (c, text = '', alert = false) => telegram('answerCallbackQuery', { callback_query_id: c.callback_query_id, ...(text ? { text, show_alert: alert } : {}) })
const getDraft = async (c) => { try { return JSON.parse((await kvGet(KEY(c.from_id))) || 'null') } catch { return null } }
const putDraft = (c, d) => kvSet(KEY(c.from_id), JSON.stringify(d))
const STYLE_NAME = { primary: '🔵 آبی', success: '🟢 سبز', danger: '🔴 قرمز', default: '⚪️ ساده' }
const MODE_NAME = { sim: '🧪 شبیه‌سازی (فقط برای ادمین‌ها می‌آید)', test: '🧪 آزمایشی (کانال تست)', live: '✅ واقعی' }

/** the draft as a Studio post (not stored) */
const asPost = (d) => normalize({ id: d.id, title: d.title, kind: 'news', text: d.text, image: d.image, cta: d.cta, toChannel: d.toChannel, toBot: d.toBot, status: 'draft' })

/** the message the admin sent → {text (HTML), image} */
function bodyOf(c) {
  const m = c.update.message || {}
  if (Array.isArray(m.photo) && m.photo.length) return { text: entitiesToHtml(m.caption ?? '', m.caption_entities), image: m.photo.at(-1).file_id }
  if (typeof m.text === 'string' && m.text !== '') return { text: entitiesToHtml(m.text, m.entities), image: '' }
  return null
}
const titleOf = (html) => (stripHtml(html).split('\n').find((l) => l.trim()) || 'پست ربات').trim().slice(0, 60)

/** the preview (exactly what customers get, with the simulation line on top) + the control card */
async function showCard(c, d, note = '') {
  if (d.cardId) await deletemessage(c.from_id, d.cardId)
  const pv = await deliver(asPost(d), [c.from_id], { preview: true })
  const s = await settingsGet()
  const l = lint(asPost(d))
  const users = Number((await one(sql`SELECT COUNT(*) AS n FROM user WHERE User_Status != 'block'`))?.n ?? 0)
  const job = await kvGet('broadcast:job')
  const lines = ['🛠 <b>ساخت پست</b> — پیش‌نمایش بالاست', '']
  lines.push('🔘 دکمه‌ها: ' + (d.cta.length ? d.cta.map((b, i) => `${i + 1}. ${esc(stripHtml(b.label || CTA[b.key].label))} (${STYLE_NAME[b.style || (i === 0 ? 'primary' : 'default')]})`).join('  ') : 'هنوز ندارد'))
  lines.push(`🎯 مقصد: ${d.toChannel ? '📢 کانال ' + esc(s.channel || '(ثبت نشده)') : ''}${d.toChannel && d.toBot ? ' + ' : ''}${d.toBot ? `🤖 ${users} کاربر ربات` : ''}${!d.toChannel && !d.toBot ? 'هیچ‌کدام (فقط پیش‌نمایش)' : ''}`)
  lines.push('⚙️ حالت ارسال: ' + (MODE_NAME[s.mode] || s.mode))
  if (job && d.toBot) { try { const j = JSON.parse(job); lines.push('', `⏳ یک ارسال همگانی قبلی هنوز در جریان است (${j.sent}/${j.total}). تا تمام یا لغو نشود، بخش ربات ارسال نمی‌شود.`) } catch { /* ignore */ } }
  if (l.errors.length) lines.push('', '⛔️ قبل از ارسال درست کنید:', ...l.errors.map((e) => '• ' + esc(e)))
  if (l.warnings.length) lines.push('', '⚠️ ' + l.warnings.map(esc).join(' · '))
  if (pv.sent?.[0] && !pv.sent[0].ok) lines.push('', '❗️ پیش‌نمایش ارسال نشد: ' + esc(pv.sent[0].error || ''))
  if (note) lines.push('', note)
  const rows = [
    [{ text: '➕ افزودن دکمه', callback_data: 'cmp_add' }, ...(d.cta.length ? [{ text: '🧹 حذف آخرین دکمه', callback_data: 'cmp_pop' }] : [])],
    [{ text: (d.toChannel ? '✅' : '⬜️') + ' کانال', callback_data: 'cmp_ch' }, { text: (d.toBot ? '✅' : '⬜️') + ' کاربران ربات', callback_data: 'cmp_bot' }],
    [{ text: '✏️ عوض کردن متن یا عکس', callback_data: 'cmp_body' }],
    ...(job && d.toBot ? [[{ text: '⏹ لغو ارسال همگانی قبلی', callback_data: 'cmp_stopold' }]] : []),
    [{ text: '🚀 ارسال', callback_data: 'cmp_send', style: 'success' }, { text: '❌ لغو پست', callback_data: 'cmp_cancel', style: 'danger' }],
  ]
  const r = await sendmessage(c.from_id, lines.join('\n'), J({ inline_keyboard: rows }), 'HTML')
  d.cardId = r?.result?.message_id ?? r?.message_id ?? 0
  await putDraft(c, d)
}

const keysKeyboard = () => {
  const ks = Object.entries(CTA).filter(([, v]) => v.ready)
  const rows = []
  for (let i = 0; i < ks.length; i += 2) rows.push(ks.slice(i, i + 2).map(([k, v]) => ({ text: v.label, callback_data: 'cmp_k_' + k })))
  rows.push([{ text: '↩️ برگشت', callback_data: 'cmp_back' }])
  return J({ inline_keyboard: rows })
}
const styleKeyboard = () => J({ inline_keyboard: [STYLES.slice(0, 2).map((s) => ({ text: STYLE_NAME[s], callback_data: 'cmp_s_' + s, ...(s !== 'default' ? { style: s } : {}) })), STYLES.slice(2).map((s) => ({ text: STYLE_NAME[s], callback_data: 'cmp_s_' + s, ...(s !== 'default' ? { style: s } : {}) }))] })

export const composerRoutes = [
  async (c) => {
    if (!isBoss(c)) return false
    const T = c.T
    if (c.text === '/post' || c.text === COMPOSER_BTN || c.text === 'ساخت پست') {
      await kvDel(KEY(c.from_id))
      await sendmessage(c.from_id, '📝 <b>ساخت پست</b>\n\nپیام را دقیقاً همان‌طور که می‌خواهید به دست مشتری برسد بفرستید: <b>متن</b>، یا <b>عکس با کپشن</b> (کپشن حداکثر ۱۰۲۴ نویسه).\n\n✨ اموجی‌های پرمیوم، بولد، ایتالیک، نقل‌قول، اسپویلر و لینک‌ها همان‌طور که می‌فرستید می‌مانند.\nبعد دکمه‌ها و مقصد را انتخاب می‌کنید و قبل از ارسال پیش‌نمایش می‌بینید.', backAdmin(c), 'HTML')
      await step(c, 'compose_body')
      return true
    }
    const st = c.user?.step ?? ''
    if (st === 'compose_body') {
      const b = bodyOf(c)
      if (!b || (!b.text.trim() && !b.image)) { await sendmessage(c.from_id, 'فقط متن، یا یک عکس با کپشن بفرستید.', backAdmin(c), 'HTML'); return true }
      const old = (await getDraft(c)) || {}
      const d = { id: old.id || 'bot' + Math.floor(Date.now() / 1000).toString(36) + Math.floor(Math.random() * 1296).toString(36), title: titleOf(b.text), text: b.text, image: b.image, cta: old.cta || [], toChannel: old.toChannel ?? true, toBot: old.toBot ?? true, cardId: old.cardId || 0 }
      await step(c, 'compose_menu')
      await sendmessage(c.from_id, '✅ متن ثبت شد.', keyboardAdmin(c), 'HTML')
      await showCard(c, d)
      return true
    }
    if (st === 'compose_url' || st === 'compose_code' || st === 'compose_label') {
      const d = await getDraft(c)
      if (!d || !d.pending) { await step(c, 'home'); return false }
      const raw = String(c.update.message?.text ?? '')
      if (raw === '') { await sendmessage(c.from_id, 'یک متن بفرستید.', null, 'HTML'); return true }
      if (st === 'compose_url') {
        if (!/^(https?:\/\/|tg:\/\/)\S+$/.test(raw.trim())) { await sendmessage(c.from_id, 'لینک باید با https:// شروع شود. دوباره بفرستید:', null, 'HTML'); return true }
        d.pending.url = raw.trim()
      } else if (st === 'compose_code') d.pending.code = raw.trim().slice(0, 40)
      else if (raw.trim() !== '-') d.pending.label = entitiesToTags(raw.trim(), c.update.message?.entities) // a premium emoji keeps its tag: the first one becomes the button's icon
      if (st !== 'compose_label') {
        await putDraft(c, d); await step(c, 'compose_label')
        await sendmessage(c.from_id, `✍️ متن دکمه را بفرستید (یک اموجی پرمیوم در ابتدای آن، آیکون دکمه می‌شود)\nیا <code>-</code> برای متن پیش‌فرض: ${esc(CTA[d.pending.key].label)}`, null, 'HTML')
        return true
      }
      await putDraft(c, d); await step(c, 'compose_menu')
      await sendmessage(c.from_id, '🎨 رنگ دکمه؟', styleKeyboard(), 'HTML')
      return true
    }
    if (!c.datain.startsWith('cmp_')) return false
    const d = await getDraft(c)
    if (!d) { await ack(c, 'پستی در حال ساخت نیست؛ /post را بزنید', true); return true }
    const dt = c.datain
    if (dt === 'cmp_add') {
      if (d.cta.length >= 4) { await ack(c, 'حداکثر ۴ دکمه', true); return true }
      await ack(c); await sendmessage(c.from_id, '➕ کدام دکمه؟ (هر دکمه دقیقاً همان کار را در ربات انجام می‌دهد)', keysKeyboard(), 'HTML'); return true
    }
    if (dt === 'cmp_back') { await ack(c); await deletemessage(c.from_id, c.message_id); return true }
    if (dt.startsWith('cmp_k_')) {
      const key = dt.slice(6)
      if (!CTA[key]) { await ack(c); return true }
      d.pending = { key }
      await putDraft(c, d); await ack(c); await deletemessage(c.from_id, c.message_id)
      if (CTA[key].custom) { await step(c, 'compose_url'); await sendmessage(c.from_id, '🔗 لینک دکمه را بفرستید (https://…):', null, 'HTML') }
      else if (CTA[key].copy) { await step(c, 'compose_code'); await sendmessage(c.from_id, '📋 کدی که با زدن دکمه کپی می‌شود را بفرستید:', null, 'HTML') }
      else { await step(c, 'compose_label'); await sendmessage(c.from_id, `✍️ متن دکمه را بفرستید (یک اموجی پرمیوم در ابتدای آن، آیکون دکمه می‌شود)\nیا <code>-</code> برای متن پیش‌فرض: ${esc(CTA[key].label)}`, null, 'HTML') }
      return true
    }
    if (dt.startsWith('cmp_s_')) {
      if (!d.pending) { await ack(c); return true }
      const s = dt.slice(6)
      d.cta.push({ ...d.pending, ...(STYLES.includes(s) ? { style: s } : {}) })
      delete d.pending
      await ack(c, 'دکمه اضافه شد'); await deletemessage(c.from_id, c.message_id)
      await showCard(c, d); return true
    }
    if (dt === 'cmp_pop') { d.cta.pop(); await ack(c); await showCard(c, d); return true }
    if (dt === 'cmp_ch') { d.toChannel = !d.toChannel; await ack(c); await showCard(c, d); return true }
    if (dt === 'cmp_bot') { d.toBot = !d.toBot; await ack(c); await showCard(c, d); return true }
    if (dt === 'cmp_body') {
      await ack(c); await step(c, 'compose_body')
      await sendmessage(c.from_id, '✏️ متن یا عکس جدید را بفرستید (دکمه‌ها و مقصد می‌مانند):', backAdmin(c), 'HTML'); return true
    }
    if (dt === 'cmp_stopold') {
      await broadcastCancel(); await ack(c, 'ارسال همگانی قبلی لغو شد', true); await showCard(c, d); return true
    }
    if (dt === 'cmp_cancel') {
      await kvDel(KEY(c.from_id)); await step(c, 'home'); await ack(c, 'لغو شد')
      await deletemessage(c.from_id, c.message_id)
      await sendmessage(c.from_id, '❌ پست لغو شد؛ چیزی ارسال نشد.', keyboardAdmin(c), 'HTML'); return true
    }
    if (dt === 'cmp_send') {
      const l = lint(asPost(d))
      if (l.errors.length) { await ack(c, '⛔️ ' + l.errors[0], true); return true }
      if (!d.toChannel && !d.toBot) { await ack(c, 'یک مقصد انتخاب کنید: کانال یا کاربران ربات', true); return true }
      const s = await settingsGet()
      const users = Number((await one(sql`SELECT COUNT(*) AS n FROM user WHERE User_Status != 'block'`))?.n ?? 0)
      const where = [d.toChannel ? `📢 کانال ${esc(s.channel)}` : '', d.toBot ? `🤖 ${users} کاربر ربات` : ''].filter(Boolean).join(' و ')
      const warn = s.mode !== 'live' ? `\n\n⚠️ حالت ارسال «${MODE_NAME[s.mode]}» است؛ پیام به مشتری‌ها نمی‌رسد.` : ''
      await ack(c)
      await sendmessage(c.from_id, `🚀 این پست الان به ${where} ارسال شود؟ ارسال شده را نمی‌شود پس گرفت.${warn}`, J({ inline_keyboard: [[{ text: '✅ بله، بفرست', callback_data: 'cmp_go', style: 'success' }, { text: '↩️ نه، برگرد', callback_data: 'cmp_back' }]] }), 'HTML')
      return true
    }
    if (dt === 'cmp_go') {
      await ack(c, 'در حال ارسال…'); await deletemessage(c.from_id, c.message_id)
      const list = await postsGet()
      const p = asPost(d)
      const at = list.findIndex((x) => x.id === p.id)
      if (at >= 0 && !['draft', 'scheduled'].includes(list[at].status)) { await sendmessage(c.from_id, 'این پست قبلاً ارسال شده است. برای پست جدید /post را بزنید.', keyboardAdmin(c), 'HTML'); return true }
      if (at >= 0) list[at] = { ...list[at], ...p }; else list.push(p)
      await postsSet(list)
      const r = await publishNow(p.id)
      const out = []
      if (!r.ok) out.push('❗️ ' + esc(r.error || 'ارسال نشد'))
      else if (r.deferred || r.error) out.push('⏳ ' + esc(r.error || 'ارسال نشد'))
      else if (r.mode === 'draft') out.push('❗️ ' + esc((await postsGet()).find((x) => x.id === p.id)?.note || 'ارسال ناموفق بود'))
      else {
        if (r.mode === 'sent') out.push('✅ ارسال شد.')
        else if (r.mode === 'tested') out.push('🧪 به کانال تست رفت (حالت آزمایشی).')
        else out.push('🧪 فقط پیش‌نمایش برای ادمین‌ها رفت (حالت شبیه‌سازی).')
        if (r.target) out.push(r.result?.every((x) => x.ok) ? `📢 کانال ${esc(r.target)}: رسید` : `📢 کانال: ${esc(r.result?.find((x) => !x.ok)?.error || 'ناموفق')}`)
        if (r.bot?.ok) out.push(`🤖 ارسال به ${r.bot.total} کاربر شروع شد (در چند دقیقه کامل می‌شود؛ پایانش را خبر می‌دهیم).`)
        else if (r.bot && !r.bot.ok) out.push('🤖 ' + esc(r.bot.error || ''))
      }
      const done = r.ok && !r.deferred && !r.error && r.mode !== 'draft'
      if (done) { await kvDel(KEY(c.from_id)); await step(c, 'home') }
      await sendmessage(c.from_id, out.join('\n') + (done ? '' : '\n\nپست سر جایش ماند؛ دوباره «🚀 ارسال» را بزنید.'), keyboardAdmin(c), 'HTML')
      return true
    }
    await ack(c)
    return true
  },
]

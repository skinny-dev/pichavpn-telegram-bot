// «🩺 مانیتورینگ» or /monitor: what the customer-path monitor (lib/custmon.js) knows right now, and a «check now» button. Administrators only; read-only.
import { sendmessage, Editmessagetext, answerCallback } from '../tg.js'
import { J } from '../php.js'
import { stateGet, custMonRun, iranStatsGet } from '../custmon.js'
import { notifyAdmins } from '../gatehealth.js'

export const MONITOR_BTN = '🩺 مانیتورینگ'
const GROUPS = [['sub:', '🔗 لینک اشتراک'], ['panel:', '🖥 پنل (خرید و تمدید)'], ['node:', '🌍 نودها'], ['orders', '🛒 سفارش‌ها'], ['iran:', '🇮🇷 از داخل ایران (کانفیگ‌ها، تونل‌ها)']]

async function view() {
  const st = await stateGet(), keys = Object.keys(st)
  const kb = J({ inline_keyboard: [[{ text: '🔄 بررسی همین حالا', callback_data: 'cm_check' }]] })
  if (!keys.length) return { text: '🩺 <b>مانیتورینگ</b>\n\nهنوز بررسی‌ای انجام نشده است. «بررسی همین حالا» را بزنید.', kb }
  const t = Math.floor(Date.now() / 1000)
  const at = Math.max(...keys.map((k) => Number(st[k].at) || 0))
  const lines = []
  for (const [prefix, title] of GROUPS) {
    const mine = keys.filter((k) => k === prefix || (prefix.endsWith(':') && k.startsWith(prefix)))
    if (prefix === 'iran:' && !mine.length) { lines.push(`${title}\n   ⚪️ گزارشی از سرور ایران نمی‌رسد (مانیتور آن‌جا نصب نشده)`); continue }
    if (!mine.length) continue
    const bad = mine.filter((k) => st[k].ok === false)
    const good = mine.length - bad.length
    lines.push(`${title}\n` + [...bad.map((k) => `   🔴 ${st[k].label}: ${st[k].reason ?? ''}`), good ? `   🟢 ${good} مورد سالم` : ''].filter(Boolean).join('\n'))
  }
  // quality of every node as the Iran server measured it in its last report
  const q = await iranStatsGet()
  if (q && Array.isArray(q.nodes) && q.nodes.length && t - Number(q.at) < 3600) {
    const mark = (n) => (n.state !== 'online' ? '🔴' : (n.loss !== null && n.loss >= 40) || (n.rtt !== null && n.rtt >= 350) ? '🔴' : (n.loss !== null && n.loss >= 10) || (n.rtt !== null && n.rtt >= 200) || n.up7d < 99 ? '🟡' : '🟢')
    const row = (n) => `${mark(n)} <code>${n.name}</code> ${n.state !== 'online' ? 'خاموش' : `${n.rtt ?? '?'}ms · افت ${n.loss ?? '?'}%`} · ۷روز ${n.up7d}%${n.mbps !== null ? ` · ${n.mbps}Mb/s` : ''}`
    lines.push(`📶 کیفیت نودها (از سرور ایران، ${Math.max(0, Math.round((t - Number(q.at)) / 60))} دقیقه پیش${q.load ? ` · بار سرور ${q.load}` : ''})\n` + q.nodes.map(row).join('\n'))
  }
  // the hourly REAL test: through every config of the test subscription, from the Iran server
  if (q && Array.isArray(q.speed) && q.speed.length && t - Number(q.speed_at) < 10800) {
    const safe = (s) => String(s ?? '').replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[ch])
    const srow = (r) => `${!r.ok ? '🔴' : r.mbps !== null && r.mbps < 2 ? '🔴' : r.mbps !== null && r.mbps < 8 ? '🟡' : '🟢'} ${safe(r.name)}: ${!r.ok ? 'وصل نمی‌شود' : `${r.mbps ?? '?'} مگابیت · ${r.ms ?? '?'}ms`}`
    lines.push(`🚀 تست واقعی کانفیگ‌ها (${Math.max(0, Math.round((t - Number(q.speed_at)) / 60))} دقیقه پیش، هر ساعت)\n` + q.speed.map(srow).join('\n'))
  }
  const nBad = keys.filter((k) => st[k].ok === false).length
  const head = nBad ? `🚨 ${nBad} مشکل باز` : '✅ همه چیز سالم است'
  return { text: `🩺 <b>مانیتورینگ</b> — ${head}\nآخرین بررسی: ${Math.max(0, Math.round((t - at) / 60))} دقیقه پیش\n\n${lines.join('\n\n')}\n\nهر تغییری (خرابی یا برگشتن) خودکار برای ادمین‌ها فرستاده می‌شود.`, kb }
}

export const adminMonitorRoutes = [
  async (c) => {
    if (c.adminRow?.rule !== 'administrator') return false
    if (c.text === MONITOR_BTN || c.text === '/monitor') {
      const v = await view()
      await sendmessage(c.from_id, v.text, v.kb, 'HTML')
      return true
    }
    if (c.datain !== 'cm_check') return false
    await answerCallback(c.callback_query_id, 'در حال بررسی…')
    await custMonRun(notifyAdmins)
    const v = await view()
    await Editmessagetext(c.from_id, c.message_id, v.text, v.kb, 'HTML')
    return true
  },
]

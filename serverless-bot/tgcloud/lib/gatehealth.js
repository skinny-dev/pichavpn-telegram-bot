// Gateway health check: is each ENABLED payment gateway reachable right now? A gateway found disconnected is hidden from the payment
// menu (catalog.js stepPaymentKb) so nobody pays into it for nothing, and it comes back by itself when it answers again.
// Runs as the cron job `gatehealth` (every 2 minutes) — never in a customer's path. A change is reported to the administrators.
//   • Variza / Paychi confirm payments through the payment relay → the relay must answer (and the gateway's own address, when no relay is used)
//   • Tetraminator → its API must answer
// Hysteresis: hidden after 2 failed checks in a row (a single timeout is not an outage), shown again after the first good one.
// Stale data (the checker stopped) counts as healthy — see gatewayDownSet().
import { one, all, sql, kvGet, kvSet } from './db.js'
import { fetch } from 'sdk'
import { withTimeout, abortAfter } from './timer.js'
import { sendmessage } from './tg.js'
import { tetraCall } from './tetraminator.js'

const now = () => Math.floor(Date.now() / 1000)
export const FAILS_TO_HIDE = 2
export const NAMES = { variza: 'واریزا', paychi: 'پی‌چی', tetraminator: 'تتراِمیناتور (پرداخت آنلاین)' }
const pay = async (k) => String((await one(sql`SELECT ValuePay FROM PaySetting WHERE NamePay = ${k}`))?.ValuePay ?? '').trim()
const filled = (v) => v !== '' && v !== '0'
const relayUrl = async () => String((await kvGet('config:pay_relay_url')) || '').replace(/\/+$/, '')

/** any HTTP answer below 500 means «the host is up» (401/404 are fine: we only ask whether the road is open) */
export async function reach(url) {
  try {
    const res = await withTimeout(fetch(url, { method: 'GET', ...abortAfter(8000) }), 8000)
    return res.status < 500 ? { ok: true } : { ok: false, reason: 'HTTP ' + res.status }
  } catch (e) { return { ok: false, reason: String((e && e.message) || e).slice(0, 80) } }
}
/** the pay page of the newest Variza link (made in the last 50 minutes, still unpaid): does it refuse payment? No fresh link → nothing to look at → fine.
 *  Only a clear «seller inactive» text counts as down; a fetch error or any other page says nothing. */
export async function varizaPage() {
  const since = Math.floor(Date.now() / 1000) - 50 * 60
  const rows = await all(sql`SELECT dec_not_confirmed AS slug, time FROM Payment_report WHERE Payment_Method = 'variza' AND payment_Status = 'Unpaid' AND dec_not_confirmed IS NOT NULL ORDER BY id DESC LIMIT 5`)
  const ts = (s) => { const m = /^(\d{4})\/(\d\d)\/(\d\d) (\d\d):(\d\d):(\d\d)$/.exec(String(s ?? '')); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000 - 12600 : 0 } // Tehran = UTC+3:30
  const fresh = rows.find((r) => /^[A-Za-z0-9]{6,40}$/.test(String(r.slug)) && ts(r.time) >= since)
  if (!fresh) return { ok: true }
  try {
    const res = await withTimeout(fetch('https://variza.ir/pay/' + fresh.slug, { method: 'GET', ...abortAfter(8000) }), 8000)
    const body = await res.text()
    if (/فروشنده\s*(موقتاً|موقتا)?\s*غیر\s*‌?فعال|seller (is )?(temporarily )?inactive/i.test(body)) return { ok: false, reason: 'حساب فروشنده در واریزا غیرفعال است' }
  } catch { /* the page could not be read: say nothing */ }
  return { ok: true }
}
export const PROBES = {
  reach,
  varizaPage,
  tetra: async () => {
    const r = await tetraCall('GET', '/payment/inquiry/diagprobe', null, 8000)
    return r.http > 0 && r.http < 500 ? { ok: true } : { ok: false, reason: r.error || 'HTTP ' + r.http }
  },
}

/** gateway → {enabled, check(probes)}: only what is switched on is checked */
const CHECKS = {
  variza: {
    enabled: async () => (await pay('variza_status')) === 'onvariza' && filled(await pay('variza_api_token')),
    check: async (p) => {
      const relay = await relayUrl() // Variza is called through the relay when there is one
      let r
      if (relay) { r = await p.reach(relay + '/pull'); if (!r.ok) return { ok: false, reason: 'relay: ' + r.reason } }
      else { const api = await pay('variza_api_url'); r = await p.reach(/^https:\/\//.test(api) ? api : 'https://variza.ir/api/v1'); if (!r.ok) return r }
      // reachable is not enough: on 2026-12-05 the seller account was switched off and every pay page said «فروشنده موقتاً غیرفعال است» for a day
      return p.varizaPage ? p.varizaPage() : r
    },
  },
  paychi: {
    enabled: async () => (await pay('paychi_status')) === 'onpaychi' && filled(await pay('paychi_api_key')),
    check: async (p) => {
      const relay = await relayUrl() // its confirmation comes back through the relay
      if (relay) { const r = await p.reach(relay + '/pull'); if (!r.ok) return { ok: false, reason: 'relay: ' + r.reason } }
      const base = await pay('paychi_base_url')
      return filled(base) ? p.reach(base.replace(/\/+$/, '')) : { ok: false, reason: 'آدرس ثبت نشده' }
    },
  },
  tetraminator: {
    enabled: async () => (await pay('tetraminator_status')) === 'ontetraminator' && filled(await pay('tetraminator_api_key')),
    check: (p) => p.tetra(),
  },
}

export const healthGet = async () => { try { return JSON.parse((await kvGet('gate:health')) || '{}') || {} } catch { return {} } }

/** one round: probe every enabled gateway, keep the state, tell `notify` about changes. → the new state */
export async function gateHealthRun(notify = async () => {}, probes = PROBES) {
  const state = await healthGet(), t = now()
  for (const [g, def] of Object.entries(CHECKS)) {
    if (!(await def.enabled())) { delete state[g]; continue }
    let r
    try { r = await def.check(probes) } catch (e) { r = { ok: true, probeError: String((e && e.message) || e).slice(0, 80) } } // OUR check broke (not the gateway): never hide a button for that
    const old = state[g] || { ok: true, fails: 0, since: t }
    const st = { ...old, at: t, last: r.ok }
    if (r.probeError) {
      st.ok = true; st.fails = 0; st.probe_error = r.probeError // shown, never reported as an outage
      if (old.ok === false) await notify(`🟢 ${NAMES[g]}: دکمه به منوی پرداخت برگشت (بررسی اتصال خودش خطا داد، نه درگاه).`)
    } else if (r.ok) {
      st.fails = 0; delete st.probe_error
      if (old.ok === false) { st.ok = true; st.since = t; await notify(`🟢 ${NAMES[g]} دوباره وصل شد؛ دکمهٔ آن به منوی پرداخت برگشت.`) }
      st.ok = true; delete st.reason
    } else {
      st.fails = (old.fails || 0) + 1; st.reason = r.reason; delete st.probe_error
      if (old.ok !== false && st.fails >= FAILS_TO_HIDE) { st.ok = false; st.since = t; await notify(`🔴 ${NAMES[g]} وصل نیست (${r.reason}). دکمهٔ آن از منوی پرداخت برداشته شد و به‌محض وصل شدن خودکار برمی‌گردد.`) }
      else st.ok = old.ok !== false
    }
    state[g] = st
  }
  await kvSet('gate:health', JSON.stringify(state))
  return state
}

/** the report goes to every administrator's chat */
export async function notifyAdmins(text) {
  for (const r of await all(sql`SELECT id_admin FROM admin WHERE rule = 'administrator'`)) if (/^\d+$/.test(String(r.id_admin))) await sendmessage(r.id_admin, text, null, 'HTML')
}

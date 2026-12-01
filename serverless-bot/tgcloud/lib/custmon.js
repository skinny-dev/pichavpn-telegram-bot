// Customer-path monitor: what a customer needs in order to buy, renew and connect — checked from the cloud, reported to the administrators.
// Runs as the cron job `custmon` (every 5 minutes). It only READS (GET requests and SELECTs): no order, user or panel setting is ever changed.
//   • the subscription host of every ACTIVE panel answers (the whole road: DNS → Iran front → tunnel → relay → panel)
//   • the panel's API answers (without it nothing can be bought or renewed)
//   • every node of the panel is connected
//   • purchases / renewals are not failing in a row (kv log:order_failures, written by the order flows)
// Hysteresis like gatehealth: told after 2 failed checks in a row (one timeout is not an outage), once; and once again when it is back.
// Off switch: kv custmon:off = '1'. What only a machine INSIDE Iran can see (each config's port, the tunnels) is watched by scripts/picha_monitor.sh.
import { all, sql, kvGet, kvSet } from './db.js'
import { fetch } from 'sdk'
import { withTimeout, abortAfter } from './timer.js'
import { reach } from './gatehealth.js'
import { panelGet } from './panel.js'

const now = () => Math.floor(Date.now() / 1000)
export const FAILS_TO_TELL = 2
export const ORDER_FAILS = 3 // this many failed orders …
export const ORDER_WINDOW = 900 // … within 15 minutes is «buying is broken», not one unlucky customer
const hostOf = (u) => { const m = /^https:\/\/([^/:?#]+)(?::(\d+))?/i.exec(String(u ?? '')); return m ? { host: m[1], port: Number(m[2] || 443) } : null }
const esc = (s) => String(s ?? '').replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[ch])
const short = (e) => String((e && e.message) || e).slice(0, 80)

export const IRAN_SILENT = 1200 // the Iran server reports every 5 minutes: 20 minutes of silence is itself a problem
export const PROBES = {
  reach,
  system: (panel) => withTimeout(panelGet(panel, '/api/system'), 10000),
  nodes: (panel) => withTimeout(panelGet(panel, '/api/nodes'), 10000),
  /** the last report of scripts/picha_monitor.sh (the Iran server), kept by the relay's mon.php. null = no relay configured */
  iran: async () => {
    const url = String((await kvGet('config:pay_relay_url')) || '').replace(/\/+$/, ''), key = String((await kvGet('config:pay_relay_key')) || '')
    if (!url || !key) return null
    const res = await withTimeout(fetch(`${url}/mon.php`, { headers: { 'X-Relay-Key': key, Accept: 'application/json' }, ...abortAfter(8000) }), 8000)
    if (res.status === 404) return null // the relay has no mon.php yet
    if (res.status !== 200) throw new Error('HTTP ' + res.status)
    return JSON.parse(await res.text())
  },
}

export const stateGet = async () => { try { return JSON.parse((await kvGet('custmon:state')) || '{}') || {} } catch { return {} } }

/** every thing checked this round → { key: {label, ok, reason} | {label, probeError} } */
async function collect(probes, t) {
  const out = {}
  const put = async (key, label, fn) => {
    try { const r = await fn(); out[key] = { label, ok: !!r.ok, reason: r.reason } } catch (e) { out[key] = { label, probeError: short(e) } } // OUR check broke: never an alarm
  }
  const panels = await all(sql`SELECT name_panel, url_panel, linksubx FROM marzban_panel WHERE status = 'active' ORDER BY code_panel`)
  const subHosts = new Set()
  for (const p of panels) {
    const name = p.name_panel
    let panelUp = true
    await put('panel:' + name, `پنل «${esc(name)}» (خرید و تمدید)`, async () => {
      const r = await probes.system(name)
      if (r && r.error) { panelUp = false; return { ok: false, reason: String(r.error).slice(0, 80) } }
      return { ok: true }
    })
    if (out['panel:' + name].probeError) panelUp = false
    const sub = hostOf(p.linksubx) || hostOf(p.url_panel)
    if (sub && sub.port === 443 && !subHosts.has(sub.host)) { // the cloud reaches 80/443 only; another port is watched from Iran
      subHosts.add(sub.host)
      await put('sub:' + sub.host, `لینک اشتراک ${esc(sub.host)}`, () => probes.reach(`https://${sub.host}/sub/monitor`))
    }
    if (!panelUp) continue // a panel that does not answer cannot list its nodes: one alarm, not two
    let nodes = null
    try { const raw = await probes.nodes(name); nodes = Array.isArray(raw) ? raw : Array.isArray(raw?.nodes) ? raw.nodes : null } catch { nodes = null }
    for (const n of nodes || []) {
      const st = String(n.status ?? '')
      if (st === 'disabled') continue
      out[`node:${name}:${n.id ?? n.name}`] = { label: `نود «${esc(n.name ?? n.id)}»`, ok: st === 'connected', reason: esc([st, n.message].filter(Boolean).join(': ').slice(0, 80)) || 'وصل نیست' }
    }
  }
  // what only the Iran server can see (each config's port, the tunnels, the front): its own report, relayed
  if (probes.iran) {
    let rep
    try { rep = await probes.iran() } catch (e) { out['iran:silent'] = { label: 'مانیتور سرور ایران', probeError: short(e) }; rep = undefined }
    const got = Number(rep?.received) || 0
    if (rep && got > 0) { // 0 = it never reported (not installed yet): nothing to say
      const age = t - got
      out['iran:silent'] = { label: 'مانیتور سرور ایران', ok: age < IRAN_SILENT, reason: `${Math.round(age / 60)} دقیقه است گزارشی از سرور ایران نرسیده (سرور، تونل یا خود مانیتور)`, noHysteresis: true }
      if (age < IRAN_SILENT) out.__iranStats = { speed_at: Number(rep.report?.speed_at) || 0, speed: (Array.isArray(rep.report?.speed) ? rep.report.speed : []).slice(0, 30).map((r) => ({ name: String(r?.name ?? '').slice(0, 40), kind: String(r?.kind ?? '').replace(/[^a-z/]/g, '').slice(0, 20), ok: r?.ok === true, ms: Number.isFinite(Number(r?.ms)) && r?.ms !== null ? Number(r.ms) : null, mbps: Number.isFinite(Number(r?.mbps)) && r?.mbps !== null ? Number(r.mbps) : null })), at: got, load: String(rep.report?.load ?? '').slice(0, 8), nodes: (Array.isArray(rep.report?.stats) ? rep.report.stats : []).slice(0, 40).map((n) => ({ name: String(n?.name ?? '').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40), state: String(n?.state ?? '').replace(/[^a-z_]/g, '').slice(0, 12), rtt: Number.isFinite(Number(n?.rtt)) && n?.rtt !== null ? Number(n.rtt) : null, loss: Number.isFinite(Number(n?.loss)) && n?.loss !== null ? Number(n.loss) : null, up7d: Number(n?.up7d) || 0, mbps: Number.isFinite(Number(n?.mbps)) && n?.mbps !== null ? Number(n.mbps) : null })) }
      if (age < IRAN_SILENT) for (const pr of (Array.isArray(rep.report?.problems) ? rep.report.problems : []).slice(0, 30)) {
        const key = String(pr?.key ?? '').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 80)
        if (key) out['iran:' + key] = { label: 'از داخل ایران', ok: false, reason: esc(String(pr.text ?? '').slice(0, 200)), noHysteresis: true } // the script already retried
      }
    }
  }
  // purchases / renewals failing in a row
  const lines = String((await kvGet('log:order_failures')) || '').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter((x) => x && Number(x.at) >= t - ORDER_WINDOW)
  const lastReason = lines.length ? esc(String(lines[lines.length - 1].reason ?? '').slice(0, 80)) : ''
  out.orders = { label: 'خرید / تمدید', ok: lines.length < ORDER_FAILS, reason: `${lines.length} سفارش ناموفق در ۱۵ دقیقهٔ اخیر${lastReason ? ' — ' + lastReason : ''}`, noHysteresis: true }
  return out
}

/** one round: check, keep the state, tell `notify` about changes only. → the new state */
export async function custMonRun(notify = async () => {}, probes = PROBES) {
  if ((await kvGet('custmon:off')) === '1') return {}
  const state = await stateGet(), t = now()
  const seen = await collect(probes, t)
  if (seen.__iranStats) { await kvSet('custmon:iran_stats', JSON.stringify(seen.__iranStats)); delete seen.__iranStats } // numbers for the admin view, not a check
  const down = [], up = []
  for (const [key, r] of Object.entries(seen)) {
    const old = state[key] || { ok: true, fails: 0, since: t }
    const st = { ...old, label: r.label, at: t }
    if (r.probeError) { st.probe_error = r.probeError; st.fails = 0 } // keeps what was known, tells nobody
    else if (r.ok) {
      delete st.probe_error; delete st.reason; st.fails = 0
      if (old.ok === false) { st.since = t; up.push(r.label) }
      st.ok = true
    } else {
      delete st.probe_error; st.fails = (old.fails || 0) + 1; st.reason = r.reason
      if (old.ok !== false && (r.noHysteresis || st.fails >= FAILS_TO_TELL)) { st.ok = false; st.since = t; down.push(`${r.label}: ${r.reason}`) }
      else st.ok = old.ok !== false
    }
    state[key] = st
  }
  for (const key of Object.keys(state)) if (!(key in seen)) {
    // an Iran-side problem is listed only while it lasts: gone from a FRESH report = solved. (A panel or node that is gone is simply no longer watched.)
    if (key.startsWith('iran:') && state[key].ok === false && seen['iran:silent']?.ok === true) up.push(`${state[key].label}: ${state[key].reason ?? ''}`)
    if (key.startsWith('iran:') && seen['iran:silent']?.ok !== true) continue // no fresh report: keep what was known
    delete state[key]
  }
  await kvSet('custmon:state', JSON.stringify(state)) // before telling: a failed send must not repeat the same alarm every round
  if (down.length) await notify(`🚨 <b>مشکل در مسیر مشتری</b>\n${down.map((x) => '• ' + x).join('\n')}`)
  if (up.length) await notify(`✅ <b>دوباره سالم شد</b>\n${up.map((x) => '• ' + x).join('\n')}`)
  return state
}

export const iranStatsGet = async () => { try { return JSON.parse((await kvGet('custmon:iran_stats')) || 'null') } catch { return null } }

/** a short text of what is down right now (for an admin button or the CLI) */
export async function custMonText() {
  const st = await stateGet(), keys = Object.keys(st)
  if (!keys.length) return 'هنوز بررسی‌ای انجام نشده است.'
  const bad = keys.filter((k) => st[k].ok === false)
  const at = Math.max(...keys.map((k) => Number(st[k].at) || 0))
  const head = `آخرین بررسی: ${Math.max(0, Math.round((now() - at) / 60))} دقیقه پیش — ${keys.length} مورد`
  return bad.length ? `${head}\n🚨 ${bad.length} مشکل:\n${bad.map((k) => `• ${st[k].label}: ${st[k].reason ?? ''}`).join('\n')}` : `${head}\n✅ همه سالم`
}

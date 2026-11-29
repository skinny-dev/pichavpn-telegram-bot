// Change ONE panel's address from the CLI only (`npx tgcloud run endpoints/admin_panel_url '{"name":"…","url":"https://panel.example.com"}'`).
// The Serverless platform lets `fetch` use only the standard ports (80/443), so a panel on :8000 etc. must be reached through a 443 address.
// Only https on the default port is accepted; credentials and everything else in the row stay as they are.
// `sub_url` (optional, alone or with `url`) sets the host customers' subscription links use («لینک اشتراک»): `{"name":"…","sub_url":"https://sub.example.com"}` — also https on 443 only.
import { EndpointError } from 'sdk'
import { one, run, sql } from '../lib/db.js'

export default async function (input, ctx) {
  if (ctx && ctx.initData) throw new EndpointError('forbidden', { code: 'FORBIDDEN' })
  const { name, url, sub_url: subUrl } = input || {}
  if (!name || (!url && !subUrl)) throw new EndpointError('name and url (and/or sub_url) are required', { code: 'ARGS' })
  const out = {}
  if (subUrl) {
    const sm = /^https:\/\/([a-z0-9]([a-z0-9.-]*[a-z0-9])?)(:443)?\/?$/i.exec(String(subUrl).trim())
    if (!sm) throw new EndpointError('sub_url: only https://host[:443] is accepted (no other port, no path, no credentials)', { code: 'URL' })
    const rowSub = await one(sql`SELECT name_panel, linksubx FROM marzban_panel WHERE name_panel = ${String(name)}`)
    if (!rowSub) throw new EndpointError('no panel with that name', { code: 'PANEL' })
    const cleanSub = 'https://' + sm[1].toLowerCase()
    await run(sql`UPDATE marzban_panel SET linksubx = ${cleanSub} WHERE name_panel = ${String(name)}`)
    out.subscription_links = { was: rowSub.linksubx ?? '', now: cleanSub }
    if (!url) return { panel: rowSub.name_panel, ...out, note: 'customers\' links now use this host; make sure it serves /sub/ on 443 BEFORE customers get new links' }
  }
  // the isolate has no URL class: parse by hand — https://host[:443][/path], nothing else
  const m = /^https:\/\/([a-z0-9]([a-z0-9.-]*[a-z0-9])?)(:443)?(\/[^?#\s@]*)?$/i.exec(String(url).trim())
  if (!m) throw new EndpointError('only https://host[:443][/path] is accepted (no other port, no credentials)', { code: 'URL' })
  const clean = 'https://' + m[1].toLowerCase() + (m[4] ? m[4].replace(/\/+$/, '') : '')
  const row = await one(sql`SELECT name_panel, url_panel FROM marzban_panel WHERE name_panel = ${String(name)}`)
  if (!row) throw new EndpointError('no panel with that name', { code: 'PANEL' })
  await run(sql`UPDATE marzban_panel SET url_panel = ${clean} WHERE name_panel = ${String(name)}`)
  return { panel: row.name_panel, was_port: (String(row.url_panel).match(/:(\d+)(\/|$)/) || [])[1] ?? 'none', now: clean, ...out }
}

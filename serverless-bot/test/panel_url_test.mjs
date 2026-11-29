// admin_panel_url: the panel address (443 only) and the host customers' subscription links use (sub_url, 443 only). CLI only.
//   node --no-warnings --import ./register.mjs panel_url_test.mjs <export dir>
import { seed } from './seed.mjs'
import { db } from 'sdk'
import { sql } from 'sdk/db'
let fails = 0
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' ' + extra}`); if (!ok) fails++ }
await seed(process.argv[2])
const ep = (await import('../tgcloud/endpoints/admin_panel_url.js')).default
const name = (await db.get(sql`SELECT name_panel FROM marzban_panel LIMIT 1`)).name_panel
await db.run(sql`UPDATE marzban_panel SET linksubx = 'https://dmc.example.org:8000' WHERE name_panel = ${name}`)
const bad = async (i) => ep(i, {}).then(() => false, () => true)
check('a Mini App call is refused', await ep({ name, sub_url: 'https://dmc.example.org' }, { initData: { user: { id: 1 } } }).then(() => false, () => true))
check('sub_url on another port, http, a path or credentials is refused', (await bad({ name, sub_url: 'https://dmc.example.org:8000' })) && (await bad({ name, sub_url: 'http://dmc.example.org' })) && (await bad({ name, sub_url: 'https://dmc.example.org/sub' })) && (await bad({ name, sub_url: 'https://u:p@dmc.example.org' })))
check('an unknown panel is refused', await bad({ name: 'no such panel', sub_url: 'https://dmc.example.org' }))
check('nothing changed after the refusals', (await db.get(sql`SELECT linksubx FROM marzban_panel WHERE name_panel = ${name}`)).linksubx === 'https://dmc.example.org:8000')
const ok = await ep({ name, sub_url: 'https://DMC.example.org:443' }, {})
check('a good sub_url (https, 443 or no port) is stored lower-case, and the answer shows was/now', ok.subscription_links.was === 'https://dmc.example.org:8000' && ok.subscription_links.now === 'https://dmc.example.org' && (await db.get(sql`SELECT linksubx FROM marzban_panel WHERE name_panel = ${name}`)).linksubx === 'https://dmc.example.org', JSON.stringify(ok))
const before = (await db.get(sql`SELECT url_panel FROM marzban_panel WHERE name_panel = ${name}`)).url_panel
check('sub_url alone leaves the panel address untouched', (await db.get(sql`SELECT url_panel FROM marzban_panel WHERE name_panel = ${name}`)).url_panel === before)
const both = await ep({ name, url: 'https://panel.example.org', sub_url: 'https://sub.example.org' }, {})
check('url and sub_url together set both', both.now === 'https://panel.example.org' && both.subscription_links.now === 'https://sub.example.org')
check('the old behaviour stays: url alone, 443 only', (await ep({ name, url: 'https://panel2.example.org' }, {})).now === 'https://panel2.example.org' && (await bad({ name, url: 'https://panel2.example.org:8000' })))
check('without url and sub_url it asks for them', await bad({ name }))
console.log(fails ? `\n${fails} FAILED` : '\nall passed'); process.exit(fails ? 1 : 0)

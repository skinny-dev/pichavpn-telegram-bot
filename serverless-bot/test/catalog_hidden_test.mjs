// «غیرفعال» (hidden) products and categories are not shown to customers at all; «ناموجود» (disable) ones are still shown with 🔴.
//   node --no-warnings --import ./register.mjs catalog_hidden_test.mjs <export dir (may be empty)>
import { seed } from './seed.mjs'
import { db } from 'sdk'
import { sql } from 'sdk/db'
let fails = 0
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' ' + extra}`); if (!ok) fails++ }
await seed(process.argv[2])
const T = { 'keyboard.productSoldOut': 'SOLD', 'users.status.backinfo': 'BACK', 'keyboard.backToPreviousMenu': 'BACK', 'common.labels.toman': ' T',
  'common.duration.1': '1M', 'common.duration.3': '3M', 'common.duration.6': '6M', 'users.sell.productSoldOut': 'SOLD_ALERT' }
for (const [k, v] of Object.entries(T)) await db.run(sql`INSERT OR REPLACE INTO texts (key, value) VALUES (${k}, ${v})`)
await db.run(sql`DELETE FROM category`); await db.run(sql`DELETE FROM product`)
const cat = (id, remark, status) => db.run(sql`INSERT INTO category (id, remark, sort_order, status) VALUES (${id}, ${remark}, ${id}, ${status})`)
await cat(1, 'Normal', 'active'); await cat(2, 'BlackFriday', 'hidden'); await cat(3, 'SoldOutCat', 'disable'); await cat(4, 'AllHiddenInside', 'active')
const prod = (code, category, status, days) => db.run(sql`INSERT INTO product (code_product, name_product, price_product, Volume_constraint, Location, Service_time, agent, category, status_product, one_buy_status, hide_panel, data_limit_reset)
  VALUES (${code}, ${'P ' + code}, '1000', '10', 'L', ${days}, 'f', ${category}, ${status}, '0', '{}', 'no_reset')`)
await prod('n1', 'Normal', 'active', '30'); await prod('n2', 'Normal', 'hidden', '30'); await prod('n3', 'Normal', 'disable', '30')
await prod('bf1', 'BlackFriday', 'active', '90'); await prod('so1', 'SoldOutCat', 'active', '30'); await prod('h1', 'AllHiddenInside', 'hidden', '180')
const { systemContext } = await import('../tgcloud/lib/bot.js')
const { keyboardCategory, keyboardProduct, keyboardTimeCategory } = await import('../tgcloud/lib/catalog.js')
const c = await systemContext(); c.from_id = '7001'
if (!(await db.get(sql`SELECT id FROM user WHERE id = '7001'`))) await db.run(sql`INSERT INTO user (id, step, Balance, agent, User_Status) VALUES ('7001', 'home', 0, 'f', 'Active')`)
c.user = await db.get(sql`SELECT * FROM user WHERE id = '7001'`); c.textbot = {}
const texts = (j) => JSON.parse(j).inline_keyboard.flat().map((b) => b.text + '|' + b.callback_data)

const cats = texts(await keyboardCategory(c, 'L', 'f'))
check('an active category is shown', cats.some((t) => t.startsWith('Normal|categorynames_1')), JSON.stringify(cats))
check('a غیرفعال (hidden) category is not shown at all', !cats.some((t) => t.includes('BlackFriday')))
check('a ناموجود category is still shown as sold out', cats.some((t) => t.includes('SoldOutCat') && t.includes('SOLD')))
check('a category whose products are all غیرفعال is not shown', !cats.some((t) => t.includes('AllHiddenInside')))

const rows = await db.all(sql`SELECT * FROM product`)
const prods = texts(await keyboardProduct(c, 'L', rows, 0, 'prodcutservice_'))
check('an active product is shown', prods.some((t) => t.includes('P n1')), JSON.stringify(prods))
check('a غیرفعال product is not shown', !prods.some((t) => t.includes('P n2')))
check('a ناموجود product is shown as sold out', prods.some((t) => t.includes('P n3') && t.includes('SOLD')))
check('products of a hidden category are not shown', !prods.some((t) => t.includes('P bf1')))

const times = texts(await keyboardTimeCategory(c, 'L', 'f'))
check('durations: 1 month (visible products) is offered', times.some((t) => t.startsWith('1M|')), JSON.stringify(times))
check('durations: 3 months (only a hidden category) and 6 months (only hidden products) are not', !times.some((t) => t.startsWith('3M|') || t.startsWith('6M|')))

// an old button of a hidden product / category is refused like a sold-out one
const { buyRoutes } = await import('../tgcloud/lib/routes/buy.js').catch(() => ({}))
const routes = buyRoutes || (await import('../tgcloud/lib/routes/buy.js')).default || []
const { calls } = await import('sdk')
const tap = async (data) => { c.datain = data; c.text = ''; c.callback_query_id = 'q'; calls.length = 0; for (const r of routes) if (await r(c)) break; return calls.some(([m, p]) => /answerCallbackQuery/i.test(m) && p.text === 'SOLD_ALERT') }
if (Array.isArray(routes) && routes.length) {
  check('tapping an old button of a غیرفعال product is refused', await tap('prodcutservice_n2'))
  check('tapping an old button of a hidden category is refused', await tap('categorynames_2'))
} else console.log('SKIP old-button checks (buy routes not exported)')

console.log(fails ? `${fails} FAILED` : 'all passed')
process.exit(fails ? 1 : 0)

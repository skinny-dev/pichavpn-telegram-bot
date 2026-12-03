// «📝 ساخت پست» in the bot: premium emoji and formatting survive, buttons (with a premium icon and a colour), audience, confirm, send through the Studio.
//   node --no-warnings --import ./register.mjs composer_test.mjs <export dir>   (an EMPTY folder works: the rows it needs are made here)
import { seed } from './seed.mjs'
import { db, calls } from 'sdk'
import { sql } from 'sdk/db'

let fails = 0
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' ' + extra}`); if (!ok) fails++ }

// ---- entities → HTML (pure)
const { entitiesToHtml } = await import('../tgcloud/lib/tgfmt.js')
check('plain text is escaped', entitiesToHtml('a<b>&c', []) === 'a&lt;b&gt;&amp;c')
check('bold + nested italic', entitiesToHtml('hello world', [{ type: 'bold', offset: 0, length: 11 }, { type: 'italic', offset: 6, length: 5 }]) === '<b>hello <i>world</i></b>')
const ce = entitiesToHtml('⚡ خودکار', [{ type: 'custom_emoji', offset: 0, length: 1, custom_emoji_id: '5368324170671202286' }])
check('a premium emoji becomes <tg-emoji>', ce === '<tg-emoji emoji-id="5368324170671202286">⚡</tg-emoji> خودکار', ce)
const sur = entitiesToHtml('😀x', [{ type: 'custom_emoji', offset: 0, length: 2, custom_emoji_id: '5368324170671202286' }, { type: 'bold', offset: 2, length: 1 }])
check('UTF-16 offsets (an emoji is 2 units)', sur === '<tg-emoji emoji-id="5368324170671202286">😀</tg-emoji><b>x</b>', sur)
check('quote, link, spoiler', entitiesToHtml('q l s', [{ type: 'blockquote', offset: 0, length: 1 }, { type: 'text_link', offset: 2, length: 1, url: 'https://t.me/x' }, { type: 'spoiler', offset: 4, length: 1 }]) === '<blockquote>q</blockquote> <a href="https://t.me/x">l</a> <tg-spoiler>s</tg-spoiler>')
check('a javascript: link is dropped (text kept)', entitiesToHtml('x', [{ type: 'text_link', offset: 0, length: 1, url: 'javascript:alert(1)' }]) === 'x')

// ---- the flow in the bot
await seed(process.argv[2])
const ADMIN = 5550001
await db.run(sql`INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES ('cron:off', '1', 0)`)
if (!(await db.get(sql`SELECT 1 AS x FROM admin WHERE id_admin = ${String(ADMIN)}`))) await db.run(sql`INSERT INTO admin (id_admin, rule) VALUES (${String(ADMIN)}, 'administrator')`)
for (const [k, v] of [['storage:premium_emoji.json', JSON.stringify({ enabled: true, buttons: true, map: { '⭐': '5000000000000000002' } })], ['studio:mode', 'live'], ['studio:channel', '@testchan'], ['config:usernamebot', 'testbot']]) await db.run(sql`INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (${k}, ${v}, 0)`)
for (let i = 0; i < 5; i++) await db.run(sql`INSERT OR IGNORE INTO user (id, step, User_Status, agent, Balance, lang) VALUES (${String(9100 + i)}, 'home', 'Active', 'f', '0', 'fa')`)
await db.run(sql`INSERT OR IGNORE INTO user (id, step, User_Status, agent, Balance, lang) VALUES (${String(ADMIN)}, 'home', 'Active', 'f', '0', 'fa')`)
const { composerRoutes } = await import('../tgcloud/lib/admin/composer.js')
// a stand-in for the bot's context: texts are not needed by the composer, any text key reads as ''
const P = () => new Proxy(function () {}, { get: (t, k) => (k === Symbol.toPrimitive || k === 'toJSON' || k === 'toString' ? () => '' : P()) })
const user = { step: 'home' }
let rule = 'administrator', uid = 1
const run = async (c) => { c.adminRow = { rule }; c.user = user; c.T = P(); c.from_id = String(ADMIN); for (const r of composerRoutes) if (await r(c)) return true; return false }
const msg = (m) => { uid++; const message = { message_id: uid, from: { id: ADMIN }, chat: { id: ADMIN, type: 'private' }, date: 1, ...m }; return run({ update: { message }, text: m.text ?? '', datain: '', message_id: uid, callback_query_id: 0 }) }
const cb = (data) => { uid++; return run({ update: { callback_query: { id: 'q' + uid, data } }, text: '', datain: data, message_id: 900 + uid, callback_query_id: 'q' + uid }) }
const to = (chat, m) => calls.filter(([meth, p]) => meth.toLowerCase() === m && String(p.chat_id) === String(chat))
const step = async () => user.step

await msg({ text: '/post' })
check('/post asks for the message', (await step()) === 'compose_body')
const caption = '⚡ کانفیگ جدید\nدرود دوستان، متن تست'
calls.length = 0
await msg({ photo: [{ file_id: 'AgACAgQAAxkBAAIBc2VfakePhotoIdForTheComposerTest001', width: 1280, height: 720 }], caption, caption_entities: [{ type: 'custom_emoji', offset: 0, length: 1, custom_emoji_id: '5368324170671202286' }, { type: 'bold', offset: 2, length: 11 }] })
const pv = to(ADMIN, 'sendphoto')
check('the preview is the photo, to the admin only', pv.length === 1 && calls.every(([, p]) => !p.chat_id || String(p.chat_id) === String(ADMIN)))
check('the preview keeps the premium emoji and the bold', /<tg-emoji emoji-id="5368324170671202286">⚡<\/tg-emoji> <b>کانفیگ جدید<\/b>/.test(String(pv[0]?.[1].caption)) || (pv[0]?.[1].caption_entities ?? []).some?.((e) => e.type === 'custom_emoji'), String(pv[0]?.[1].caption).slice(0, 200))
check('the card says a button is still missing', to(ADMIN, 'sendmessage').some(([, p]) => /حداقل یک دکمه/.test(String(p.text))))

await cb('cmp_add')
await cb('cmp_k_help')
check('picking a button asks for its label', (await step()) === 'compose_label')
await msg({ text: '🔄 به‌روزرسانی اشتراک', entities: [{ type: 'custom_emoji', offset: 0, length: 2, custom_emoji_id: '5375338737028841420' }] })
await cb('cmp_s_success')
const { postsGet } = await import('../tgcloud/lib/studio.js')
const kvDraft = JSON.parse((await db.get(sql`SELECT value FROM kv WHERE key = ${'composer:' + ADMIN}`))?.value ?? '{}')
check('the button is stored with its premium label and colour', kvDraft.cta?.[0]?.key === 'help' && /<tg-emoji emoji-id="5375338737028841420">/.test(kvDraft.cta[0].label) && kvDraft.cta[0].style === 'success', JSON.stringify(kvDraft.cta))

calls.length = 0
await cb('cmp_send')
check('«send» asks to confirm and says where it goes', to(ADMIN, 'sendmessage').some(([, p]) => /@testchan/.test(String(p.text)) && /کاربر ربات/.test(String(p.text))))
check('nothing went out before the confirmation', !to('@testchan', 'sendphoto').length && !(await db.get(sql`SELECT value FROM kv WHERE key = 'broadcast:job'`)))

calls.length = 0
await cb('cmp_go')
const ch = to('@testchan', 'sendphoto')
check('the channel got the photo post', ch.length === 1, JSON.stringify(calls.map(([m, p]) => [m, p.chat_id])))
const mk = JSON.stringify(ch[0]?.[1].reply_markup ?? '')
check('the channel button got the premium icon and the green colour', /icon_custom_emoji_id/.test(mk) && /5375338737028841420/.test(mk) && /success/.test(mk), mk.slice(0, 300))
check('the button is a deep link to the help action', /start=ch_.*_help/.test(mk))
const job = JSON.parse((await db.get(sql`SELECT value FROM kv WHERE key = 'broadcast:job'`))?.value ?? 'null')
check('the bot users broadcast was started with the photo, the emoji and the button', job && job.type === 'photo' && /tg-emoji/.test(job.text) && /5375338737028841420/.test(job.markup), JSON.stringify(job)?.slice(0, 200))
const post = (await postsGet()).find((p) => p.id === kvDraft.id)
check('it is a sent Studio post (visible in the Mini App)', post?.status === 'sent' && post.audience === 'both')
check('the draft is cleared and the admin is home', !(await db.get(sql`SELECT value FROM kv WHERE key = ${'composer:' + ADMIN}`)) && (await step()) === 'home')
check('the admin is told it went out', to(ADMIN, 'sendmessage').some(([, p]) => /✅ ارسال شد/.test(String(p.text))))

// a second post while that broadcast is still running: nothing is sent, the post waits, the admin may cancel the old one
await msg({ text: '/post' })
await msg({ text: 'درود، پست دوم' })
await cb('cmp_add'); await cb('cmp_k_buy'); await msg({ text: '-' }); await cb('cmp_s_primary')
calls.length = 0
await cb('cmp_go')
check('while a broadcast runs, the second post is held (channel not sent twice)', !to('@testchan', 'sendmessage').length && to(ADMIN, 'sendmessage').some(([, p]) => /همگانی/.test(String(p.text))))
await cb('cmp_stopold')
check('«cancel the previous broadcast» removes it', !(await db.get(sql`SELECT value FROM kv WHERE key = 'broadcast:job'`)))
calls.length = 0
await cb('cmp_go')
check('then the second post goes out', to('@testchan', 'sendmessage').length === 1)

// not the main admin → nothing
rule = 'support'; user.step = 'home'
calls.length = 0
await msg({ text: '/post' })
check('a support admin cannot open the composer', (await step()) !== 'compose_body')

console.log(fails ? `\n${fails} FAILED` : '\nall passed')
process.exit(fails ? 1 : 0)

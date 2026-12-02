// Manna's reminders: KATY reaching people outside the app, by push notification and (if they want) by email.
//
//   {"action":"tick"}     pg_cron, every hour (manna.notify_tick() in the migration), with the shared secret as a
//                         Bearer token. For each person: tonight's summary once their hour comes, and any new alerts
//                         between 8 am and 10 pm. Each is logged in manna.notify_log so it goes out once.
//   {"action":"config"}   the app: the VAPID public key to subscribe with, and whether email is set up.
//   {"action":"test", "channel":"push"|"email"}
//                         the app, signed in: send today's summary now, to this person's devices or inbox.
//
// Secrets (supabase secrets set …, or supabase/functions/.env locally):
//   VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY   from `npx web-push generate-vapid-keys`; make them once
//   VAPID_SUBJECT                         mailto:you@example.com or the app's https address (Apple insists on one)
//   MANNA_NOTIFY_SECRET                   any long random string; the same goes in Vault as manna_notify_secret
//   RESEND_API_KEY, MANNA_EMAIL_FROM      optional: email through Resend (resend.com)
//   MANNA_APP_URL                         optional: the app's address, for the button in emails
//
// Deploy:  npx supabase functions deploy manna-notify --no-verify-jwt   (pg_cron sends the secret, not a Supabase login)
import { createClient } from 'npm:@supabase/supabase-js@2'
import { clean, type Data, type Settings, TABLES, type TableName } from '../manna-mcp/money.ts'
import {
  ALERT_HOURS, type Clock, DEFAULT_PREFS, type Email, type Message, type Prefs,
  alertsEmail, alertsFor, bundle, clockIn, digestEmail, digestFor, inUse,
} from './compose.ts'
import { type Subscription, type Vapid, sendPush } from './webpush.ts'

const TZ = Deno.env.get('MANNA_TZ') ?? 'Asia/Manila'
const SECRET = Deno.env.get('MANNA_NOTIFY_SECRET') ?? ''
const APP_URL = (Deno.env.get('MANNA_APP_URL') ?? '').replace(/\/+$/, '')
const RESEND = Deno.env.get('RESEND_API_KEY') ?? ''
const FROM = Deno.env.get('MANNA_EMAIL_FROM') ?? 'KATY from Manna <onboarding@resend.dev>'

function vapid(): Vapid | null {
  const publicKey = Deno.env.get('VAPID_PUBLIC_KEY')
  const privateKey = Deno.env.get('VAPID_PRIVATE_KEY')
  if (!publicKey || !privateKey) return null
  return { publicKey: publicKey.trim(), privateKey: privateKey.trim(), subject: Deno.env.get('VAPID_SUBJECT') || APP_URL || 'mailto:manna@localhost' }
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } })

// ---------------------------------------------------------------- database (service role; every query pinned to one user_id)

function serviceKey(): string {
  const legacy = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (legacy) return legacy
  try {
    const keys = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') ?? '{}') as Record<string, string>
    const k = keys.default ?? Object.values(keys)[0]
    if (k) return k
  } catch { /* fall through */ }
  throw new Error('no service key in the function environment (SUPABASE_SERVICE_ROLE_KEY)')
}
const connect = () =>
  createClient(Deno.env.get('SUPABASE_URL')!, serviceKey(), { db: { schema: 'manna' }, auth: { persistSession: false, autoRefreshToken: false } })
let admin: ReturnType<typeof connect> | null = null
const sb = () => (admin ??= connect())

async function all(table: TableName, uid: string) {
  const rows: unknown[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb().from(table).select('*').eq('user_id', uid).order('id').range(from, from + 999)
    if (error) throw new Error(`${table}: ${error.message}`)
    rows.push(...(data ?? []).map(clean))
    if (!data || data.length < 1000) return rows
  }
}

async function load(uid: string): Promise<Data> {
  const [settings, ...tables] = await Promise.all([
    sb().from('settings').select('*').eq('user_id', uid).maybeSingle(),
    ...TABLES.map((t) => all(t, uid)),
  ])
  if (settings.error) throw new Error(settings.error.message)
  const data = {
    settings: settings.data ? clean(settings.data as Settings) : { user_id: uid, currency: 'PHP', tithe_percent: 10, onboarded_at: null },
  } as Data
  TABLES.forEach((t, i) => ((data[t] as unknown[]) = tables[i] as unknown[]))
  return data
}

type Sub = Subscription & { id: string; user_id: string }

async function subsOf(uid?: string): Promise<Sub[]> {
  let q = sb().from('push_subscriptions').select('id, user_id, endpoint, p256dh, auth')
  if (uid) q = q.eq('user_id', uid)
  const { data, error } = await q
  if (error) throw new Error(`push_subscriptions: ${error.message}`)
  return (data ?? []) as Sub[]
}

async function prefsOf(uid?: string): Promise<Map<string, Prefs>> {
  let q = sb().from('notify_settings').select('*')
  if (uid) q = q.eq('user_id', uid)
  const { data, error } = await q
  if (error) throw new Error(`notify_settings: ${error.message}`)
  return new Map((data ?? []).map((r) => [r.user_id as string, { ...DEFAULT_PREFS, ...(r as Partial<Prefs>) }]))
}

/** Mark these as sent; returns the ones that weren't already (so two overlapping runs never send twice). */
async function claim(uid: string, keys: string[]): Promise<Set<string>> {
  if (!keys.length) return new Set()
  const { data, error } = await sb().from('notify_log')
    .upsert(keys.map((key) => ({ user_id: uid, key })), { onConflict: 'user_id,key', ignoreDuplicates: true })
    .select('key')
  if (error) throw new Error(`notify_log: ${error.message}`)
  return new Set((data ?? []).map((r) => r.key as string))
}

/** Sending failed everywhere: forget the claim so the next hour tries again. */
async function unclaim(uid: string, keys: string[]) {
  if (keys.length) await sb().from('notify_log').delete().eq('user_id', uid).in('key', keys)
}

const emails = new Map<string, string | null>()
async function emailOf(uid: string): Promise<string | null> {
  if (emails.has(uid)) return emails.get(uid)!
  const { data } = await sb().auth.admin.getUserById(uid)
  const e = data?.user?.email ?? null
  emails.set(uid, e)
  return e
}

// ---------------------------------------------------------------- sending

/** One message to all of someone's devices. Forgets the ones that unsubscribed. How many got it. */
async function pushTo(subs: Sub[], m: Message, v: Vapid, topic?: string): Promise<number> {
  const results = await Promise.all(subs.map((s) => sendPush(s, { title: m.title, body: m.body, url: m.url, tag: m.tag }, v, { topic, ttl: 12 * 3600 })))
  const gone = subs.filter((_, i) => results[i].gone).map((s) => s.id)
  const ok = subs.filter((_, i) => results[i].ok).map((s) => s.id)
  if (gone.length) await sb().from('push_subscriptions').delete().in('id', gone)
  if (ok.length) await sb().from('push_subscriptions').update({ last_sent_at: new Date().toISOString() }).in('id', ok)
  return ok.length
}

async function sendEmail(to: string, e: Email): Promise<boolean> {
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: FROM, to: [to], subject: e.subject, html: e.html, text: e.text }),
    })
    if (!res.ok) console.warn('manna-notify email', res.status, (await res.text()).slice(0, 300))
    else await res.body?.cancel()
    return res.ok
  } catch (err) {
    console.warn('manna-notify email failed', err)
    return false
  }
}

// ---------------------------------------------------------------- the hourly rounds

type Report = { people: number; pushed: number; emailed: number; errors: number }

async function rounds(uid: string, p: Prefs, subs: Sub[], c: Clock, v: Vapid | null, r: Report) {
  const push = Boolean(v) && subs.length > 0
  const mail = Boolean(RESEND)
  const digestPush = push && p.digest
  const digestMail = mail && p.email_digest
  const anyAlert = p.alert_bills || p.alert_budgets || p.alert_loans || p.alert_cards
  const alertPush = push && p.alerts && anyAlert
  const alertMail = mail && p.email_alerts && anyAlert
  const digestTime = c.hour >= p.digest_hour && (digestPush || digestMail)
  const alertTime = c.hour >= ALERT_HOURS.from && c.hour <= ALERT_HOURS.to && (alertPush || alertMail)
  if (!digestTime && !alertTime) return

  const d = await load(uid)
  if (!inUse(d)) return
  r.people++

  if (digestTime) {
    const g = digestFor(d, p, c)
    if (g && digestPush && (await claim(uid, [`push:${g.key}`])).size) {
      if (await pushTo(subs, g, v!, 'digest')) r.pushed++
      else await unclaim(uid, [`push:${g.key}`])
    }
    // by email: the week's and the month's only; a daily email would be too much
    if (g && g.kind !== 'day' && digestMail && (await claim(uid, [`email:${g.key}`])).size) {
      const to = await emailOf(uid)
      if (to && (await sendEmail(to, digestEmail(g, APP_URL)))) r.emailed++
      else await unclaim(uid, [`email:${g.key}`])
    }
  }

  if (alertTime) {
    const list = alertsFor(d, p, c)
    if (alertPush && list.length) {
      const fresh = await claim(uid, list.map((m) => `push:${m.key}`))
      const todo = list.filter((m) => fresh.has(`push:${m.key}`))
      if (todo.length) {
        if (await pushTo(subs, bundle(todo), v!)) r.pushed++
        else await unclaim(uid, todo.map((m) => `push:${m.key}`))
      }
    }
    if (alertMail && list.length) {
      const fresh = await claim(uid, list.map((m) => `email:${m.key}`))
      const todo = list.filter((m) => fresh.has(`email:${m.key}`))
      if (todo.length) {
        const to = await emailOf(uid)
        if (to && (await sendEmail(to, alertsEmail(todo, APP_URL)))) r.emailed++
        else await unclaim(uid, todo.map((m) => `email:${m.key}`))
      }
    }
  }
}

async function tick(now?: Date): Promise<Report & { clock: Clock }> {
  const c = clockIn(TZ, now)
  const v = vapid()
  const [subs, prefs] = await Promise.all([subsOf(), prefsOf()])
  const byUser = new Map<string, Sub[]>()
  for (const s of subs) byUser.set(s.user_id, [...(byUser.get(s.user_id) ?? []), s])
  const people = new Set(byUser.keys())
  if (RESEND) for (const [uid, p] of prefs) if (p.email_digest || p.email_alerts) people.add(uid)

  const r: Report = { people: 0, pushed: 0, emailed: 0, errors: 0 }
  for (const uid of people) {
    try {
      await rounds(uid, prefs.get(uid) ?? DEFAULT_PREFS, byUser.get(uid) ?? [], c, v, r)
    } catch (e) {
      r.errors++
      console.error('manna-notify', uid, e)
    }
  }
  await sb().from('notify_log').delete().lt('sent_at', new Date(Date.now() - 120 * 86_400_000).toISOString())
  return { ...r, clock: c }
}

// ---------------------------------------------------------------- requests

function same(a: string, b: string): boolean {
  if (!a || a.length !== b.length) return false
  let x = 0
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return x === 0
}

const bearer = (req: Request) => (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '')

async function signedIn(req: Request): Promise<string | null> {
  const token = bearer(req)
  if (!token) return null
  const { data, error } = await sb().auth.getUser(token)
  return error ? null : (data.user?.id ?? null)
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405)
  let body: { action?: string; channel?: string }
  try {
    body = await req.json()
  } catch {
    return json({ error: 'Send JSON.' }, 400)
  }

  try {
    if (body.action === 'tick') {
      if (!SECRET || !same(bearer(req), SECRET)) return json({ error: 'not allowed' }, 401)
      return json(await tick())
    }

    if (body.action === 'config') {
      return json({ publicKey: vapid()?.publicKey ?? null, email: Boolean(RESEND) })
    }

    if (body.action === 'test') {
      const uid = await signedIn(req)
      if (!uid) return json({ error: 'Sign in first.' }, 401)
      const c = clockIn(TZ)
      const p = (await prefsOf(uid)).get(uid) ?? DEFAULT_PREFS
      const d = await load(uid)
      if (body.channel === 'email') {
        if (!RESEND) return json({ error: 'Email isn’t set up on the server yet (RESEND_API_KEY).' }, 400)
        const to = await emailOf(uid)
        if (!to) return json({ error: 'Your account has no email address.' }, 400)
        const ok = await sendEmail(to, digestEmail(digestFor(d, p, c, 'week')!, APP_URL))
        return ok ? json({ sent: 1, to }) : json({ error: 'The email service said no. Check the function’s logs.' }, 502)
      }
      const v = vapid()
      if (!v) return json({ error: 'Push isn’t set up on the server yet (VAPID keys).' }, 400)
      const subs = await subsOf(uid)
      if (!subs.length) return json({ error: 'No phone is signed up for reminders yet.' }, 400)
      const sent = await pushTo(subs, digestFor(d, p, c, 'day')!, v)
      return sent ? json({ sent, devices: subs.length }) : json({ error: 'The push service didn’t take it. Try turning reminders off and on.' }, 502)
    }

    return json({ error: 'Unknown action.' }, 400)
  } catch (e) {
    console.error('manna-notify', e)
    return json({ error: 'Something went wrong. Try again in a moment.' }, 500)
  }
})

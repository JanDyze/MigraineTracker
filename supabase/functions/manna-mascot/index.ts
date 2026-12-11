// Manna's mascot, talking. Someone types "lunch 250 gcash, paid meralco" or sends receipt photos, and Claude
// answers with entries marked ready (the app saves them at once, with Undo) or needs (the app asks, with
// tap-to-answer chips). Nothing is written here except the usage count: the app does the saving.
//
// Secrets (supabase/functions/.env locally, `supabase secrets set` in the cloud):
//   ANTHROPIC_API_KEY        required
//   MANNA_MODEL              default claude-haiku-5-5
//   MANNA_AI_MONTHLY_LIMIT   default 100 (a message is 1 unit, plus 1 per photo)
//   MANNA_AI_UNLIMITED       comma-separated user ids or emails with no limit
import { createClient } from 'npm:@supabase/supabase-js@2'
import { system, TOOL, type Context, type EntryOut } from './prompt.ts'
import { cleanEntries, cleanPhotos, ownVoice } from './clean.ts'
import { current, refund, resetsOn, spend } from './usage.ts'

const MODEL = Deno.env.get('MANNA_MODEL') ?? 'claude-haiku-5-5'
const KEY = Deno.env.get('ANTHROPIC_API_KEY')
const TYPES = ['image/jpeg', 'image/png', 'image/webp']
// what one message may cost: list sizes, text lengths, and the whole system prompt
const CAPS = { accounts: 100, categories: 150, people: 300, places: 300, bills: 100, notes: 50, recent: 20, budgets: 150, goals: 50, loans: 100 }
/** A few figures from the app, as numbers (anything else becomes 0). */
const figures = <K extends string>(v: unknown, keys: readonly K[]): Record<K, number> | undefined => {
  if (!v || typeof v !== 'object') return undefined
  return Object.fromEntries(keys.map((k) => [k, Number.isFinite(Number((v as Record<string, unknown>)[k])) ? Number((v as Record<string, unknown>)[k]) : 0])) as Record<K, number>
}
const MAX_DRAFTS = 10
const MAX_DRAFTS_JSON = 8000
const MAX_SYSTEM = 60_000

/** A list from the app, at most n long, every string in it cut to `len` (note bodies to 300). */
function capList<T>(v: T[] | undefined, n: number, len = 120): T[] {
  const cut = (x: unknown, k?: string): unknown =>
    typeof x === 'string'
      ? x.slice(0, k === 'body' ? 300 : len)
      : Array.isArray(x)
        ? x.slice(0, 10).map((y) => cut(y))
        : x && typeof x === 'object'
          ? Object.fromEntries(Object.entries(x).map(([key, val]) => [key, cut(val, key)]))
          : x
  return (Array.isArray(v) ? v : []).filter((x) => x && typeof x === 'object').slice(0, n).map((x) => cut(x) as T)
}

/** Open drafts, at most 10 and 8000 characters of JSON; extra drafts are dropped. */
function capDrafts(v: EntryOut[] | undefined): EntryOut[] {
  const out: EntryOut[] = []
  for (const d of (Array.isArray(v) ? v : []).slice(0, MAX_DRAFTS)) {
    if (!d || typeof d !== 'object') continue
    if (JSON.stringify([...out, d]).length > MAX_DRAFTS_JSON) break
    out.push(d)
  }
  return out
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } })

type Body = {
  message?: string
  images?: { media_type: string; data: string }[]
  /** older apps: one photo */
  image?: { media_type: string; data: string }
  history?: { role: 'user' | 'assistant'; text: string }[]
  drafts?: EntryOut[]
  context?: Context
  /** true: only report this month's usage, don't ask Claude */
  usageOnly?: boolean
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405)
  if (!KEY) return json({ error: 'KATY isn’t set up yet: add ANTHROPIC_API_KEY to the function’s secrets.' }, 503)

  // signed-in users only
  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } } })
  const { data: auth } = await sb.auth.getUser()
  const who = auth?.user
  if (!who) return json({ error: 'Please sign in again.' }, 401)

  let body: Body
  try {
    body = await req.json()
  } catch {
    return json({ error: 'Bad request' }, 400)
  }
  if (!body || typeof body !== 'object') return json({ error: 'Bad request' }, 400)
  if (body.usageOnly) return json({ usage: await current(who) })

  const message = String(body.message ?? '').slice(0, 1000).trim()
  // older apps sent one photo as `image`
  const images = Array.isArray(body.images) ? body.images : body.image ? [body.image] : []
  if (images.length > 4) return json({ error: 'Up to 4 photos at a time, please.' }, 400)
  if (images.some((i) => !TYPES.includes(i?.media_type) || typeof i?.data !== 'string' || i.data.length > 2_800_000))
    return json({ error: 'One of those photos is too big or not a picture I can read.' }, 400)
  const c = body.context
  if ((!message && !images.length) || !c || !Array.isArray(c.accounts) || !Array.isArray(c.categories)) return json({ error: 'Say something first.' }, 400)
  const ctx: Context = {
    today: String(c.today ?? '').slice(0, 10),
    tithePercent: Number(c.tithePercent) || 0,
    titheAmount: c.titheAmount != null && Number.isFinite(Number(c.titheAmount)) && Number(c.titheAmount) >= 0 ? Number(c.titheAmount) : null,
    accounts: capList(c.accounts, CAPS.accounts),
    categories: capList(c.categories, CAPS.categories),
    people: capList(c.people, CAPS.people),
    places: capList(c.places, CAPS.places),
    bills: capList(c.bills, CAPS.bills),
    notes: capList(c.notes, CAPS.notes),
    recent: capList(c.recent, CAPS.recent),
    month: c.month ? { month: String(c.month.month ?? '').slice(0, 7), ...figures(c.month, ['income', 'spent', 'given', 'budget', 'left', 'perDay'] as const)! } : undefined,
    budgets: capList(c.budgets, CAPS.budgets),
    goals: capList(c.goals, CAPS.goals),
    loans: capList(c.loans, CAPS.loans),
    tithe: figures(c.tithe, ['due', 'given', 'left'] as const),
    challenge: c.challenge && typeof c.challenge === 'object'
      ? { title: String(c.challenge.title ?? '').slice(0, 120), line: String(c.challenge.line ?? '').slice(0, 160), state: (['on', 'won', 'lost', 'gone'] as const).find((s) => s === c.challenge?.state) ?? 'on' }
      : null,
    camp: c.camp ? figures(c.camp, ['items', 'palms'] as const) : undefined,
    badges: c.badges && typeof c.badges === 'object'
      ? {
          ...figures(c.badges, ['earned', 'of'] as const)!,
          newest: c.badges.newest && typeof c.badges.newest === 'object'
            ? { name: String(c.badges.newest.name ?? '').slice(0, 40), on: String(c.badges.newest.on ?? '').slice(0, 10) }
            : null,
        }
      : undefined,
  }
  const drafts = capDrafts(body.drafts)
  const prompt = system(ctx, drafts)
  if (prompt.length > MAX_SYSTEM) return json({ error: 'That’s too much for KATY at once.' }, 400)

  // count it before Claude is asked; over the limit costs nothing
  let usage
  try {
    usage = await spend(who, images.length)
  } catch (e) {
    console.error(e)
    return json({ error: 'I couldn’t check your KATY messages just now. Try again in a moment.' }, 502)
  }
  if (!usage) return json({ error: 'You’ve used this month’s KATY messages.', resetsOn: resetsOn(), usage: await current(who) }, 429)

  // anything that goes wrong after we've counted the message gives it back
  try {
    const content = images.length
      ? [
          ...images.flatMap((img, i) => [
            { type: 'text', text: `Photo ${i}:` },
            { type: 'image', source: { type: 'base64', media_type: img.media_type, data: img.data } },
          ]),
          { type: 'text', text: message || (images.length === 1 ? 'Here’s a photo. Please record it.' : 'Here are some photos. Please record them.') },
        ]
      : message
    const history = (Array.isArray(body.history) ? body.history : [])
      .slice(-8)
      .map((m) => m && { role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.text || '(sent a photo)').slice(0, 1500) })
      .filter((m) => !!m)
    while (history[0]?.role === 'assistant') history.shift()

    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 4096,
        system: prompt,
        tools: [TOOL],
        tool_choice: { type: 'tool', name: 'respond' },
        messages: [...history, { role: 'user', content }],
      }),
    })
    if (!res.ok) {
      console.error('anthropic', res.status, await res.text())
      await refund(who, images.length).catch(() => undefined)
      return json({ error: 'KATY couldn’t think just now. Try again in a moment.' }, 502)
    }
    const out = await res.json()
    // cut off part way: some entries may be missing, so say so rather than save half a receipt
    if (out.stop_reason === 'max_tokens') {
      await refund(who, images.length).catch(() => undefined)
      return json({ error: 'That was a lot at once. Try fewer photos at a time.' }, 502)
    }
    const call = (out.content ?? []).find((b: { type: string }) => b.type === 'tool_use')
    if (!call) {
      await refund(who, images.length).catch(() => undefined)
      return json({ reply: 'Sorry, I didn’t catch that.', entries: [], photos: [], usage: { ...usage, used: Math.max(0, usage.used - 1 - images.length) } })
    }
    return json({
      reply: ownVoice(String(call.input.reply ?? '').slice(0, 1000)),
      entries: cleanEntries(call.input.entries, ctx, images.length),
      photos: cleanPhotos(call.input.photos, images.length),
      usage,
    })
  } catch (e) {
    console.error(e)
    await refund(who, images.length).catch(() => undefined)
    return json({ error: 'KATY couldn’t think just now. Try again in a moment.' }, 502)
  }
})

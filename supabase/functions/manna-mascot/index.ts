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
import { cleanEntries, cleanPhotos } from './clean.ts'
import { current, refund, resetsOn, spend } from './usage.ts'

const MODEL = Deno.env.get('MANNA_MODEL') ?? 'claude-haiku-5-5'
const KEY = Deno.env.get('ANTHROPIC_API_KEY')
const TYPES = ['image/jpeg', 'image/png', 'image/webp']

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } })

type Body = {
  message?: string
  images?: { media_type: string; data: string }[]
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
  const images = Array.isArray(body.images) ? body.images : []
  if (images.length > 4) return json({ error: 'Up to 4 photos at a time, please.' }, 400)
  if (images.some((i) => !TYPES.includes(i?.media_type) || typeof i?.data !== 'string' || i.data.length > 2_800_000))
    return json({ error: 'One of those photos is too big or not a picture I can read.' }, 400)
  const c = body.context
  if ((!message && !images.length) || !c || !Array.isArray(c.accounts) || !Array.isArray(c.categories)) return json({ error: 'Say something first.' }, 400)
  const arr = <T>(v: T[] | undefined): T[] => (Array.isArray(v) ? v : [])
  const ctx: Context = {
    today: c.today,
    tithePercent: c.tithePercent,
    accounts: arr(c.accounts),
    categories: arr(c.categories),
    people: arr(c.people),
    places: arr(c.places),
    bills: arr(c.bills),
    notes: arr(c.notes),
    recent: arr(c.recent),
  }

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
    const drafts = (Array.isArray(body.drafts) ? body.drafts : []).slice(0, 10)

    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 2048,
        system: system(ctx, drafts),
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
    const call = (out.content ?? []).find((b: { type: string }) => b.type === 'tool_use')
    if (!call) {
      await refund(who, images.length).catch(() => undefined)
      return json({ reply: 'Sorry, I didn’t catch that.', entries: [], photos: [], usage })
    }
    return json({
      reply: String(call.input.reply ?? '').slice(0, 1000),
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

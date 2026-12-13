// Dewly's AI look, on demand. The app sends which day (or which two days and angle) to look at; this function
// reads that person's own photos and recorded levels with their login (RLS), asks Claude to describe what is
// visible, and saves the answer to dewly.assessments, apart from what they recorded. Nothing is sent to Claude
// unless someone taps the button.
//
// Secrets (supabase/functions/.env locally, `supabase secrets set` in the cloud):
//   ANTHROPIC_API_KEY        required
//   DEWLY_MODEL              default claude-opus-5-5
//   DEWLY_AI_MONTHLY_LIMIT   looks per person per month, default 30
//   DEWLY_AI_UNLIMITED       comma-separated user ids or emails that are counted but never refused
import Anthropic from 'npm:@anthropic-ai/sdk@1'
import { createClient } from 'npm:@supabase/supabase-js@2'
import { clean, content, SCHEMA, SYSTEM, type Context, type ImageType, type Kind, type Recorded, type Shot } from './prompt.ts'

const MODEL = Deno.env.get('DEWLY_MODEL') ?? 'claude-opus-5-5'
const KEY = Deno.env.get('ANTHROPIC_API_KEY')
const BUCKET = 'dewly-photos'
const ANGLES = ['front', 'left', 'right', 'close']
const METRICS = ['acne', 'redness', 'oiliness', 'dryness', 'texture', 'pigmentation'] as const
const MAX_PHOTO = 4_500_000 // bytes; the app saves 1440px JPEGs, well under this
// models that take the server-side refusal fallback (others would reject the parameter)
const FALLBACKS = /^claude-(opus-5|fable-5|mythos-5|sonnet-5-5)/.test(MODEL)

const LIMIT = (() => {
  const n = Number(Deno.env.get('DEWLY_AI_MONTHLY_LIMIT') ?? '')
  return Number.isInteger(n) && n > 0 ? n : 30
})()
const UNLIMITED = (Deno.env.get('DEWLY_AI_UNLIMITED') ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } })
const isDay = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)

type Who = { id: string; email?: string | null }
type Usage = { used: number; limit: number | null }
const admin = () => createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { db: { schema: 'dewly' } })
const capFor = (who: Who) => (UNLIMITED.some((u) => [who.id.toLowerCase(), (who.email ?? '').toLowerCase()].includes(u)) ? null : LIMIT)

/** Count one look. Returns the usage, or null when it would go over the cap. */
async function spend(who: Who, units: number): Promise<Usage | null> {
  const cap = capFor(who)
  const { data, error } = await admin().rpc('use_ai', { p_user: who.id, p_units: units, p_cap: units > 0 ? cap : null })
  if (error) throw new Error(`usage: ${error.message}`)
  return data === -1 ? null : { used: Number(data), limit: cap }
}
const refund = (who: Who) => spend(who, -1).catch((e) => console.error('refund failed', e))

async function current(who: Who): Promise<Usage> {
  const month = `${new Date().toISOString().slice(0, 7)}-01`
  const { data } = await admin().from('ai_usage').select('units').eq('user_id', who.id).eq('month', month).maybeSingle()
  return { used: Number(data?.units ?? 0), limit: capFor(who) }
}

function base64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

type Body = { kind?: Kind; day?: string; before?: string; angle?: string; usage?: boolean }

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405)

  // signed-in people only, reading with their own login so RLS keeps them to their own photos
  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    db: { schema: 'dewly' },
    global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } },
  })
  const { data: auth } = await sb.auth.getUser()
  const who = auth?.user
  if (!who) return json({ error: 'Please sign in again.' }, 401)

  let body: Body
  try {
    body = await req.json()
  } catch {
    return json({ error: 'Bad request' }, 400)
  }
  if (body?.usage) return json({ usage: await current(who) })
  if (!KEY) return json({ error: 'AI looks aren’t set up yet: add ANTHROPIC_API_KEY to the function’s secrets.' }, 503)

  const kind: Kind = body.kind === 'compare' ? 'compare' : 'day'
  if (!isDay(body.day) || (kind === 'compare' && (!isDay(body.before) || body.before >= body.day))) return json({ error: 'Bad request' }, 400)
  if (body.angle != null && !ANGLES.includes(body.angle)) return json({ error: 'Bad request' }, 400)
  const days = kind === 'compare' ? [body.before!, body.day] : [body.day]

  // their records and photos for those days
  const [s, c, ph, pr] = await Promise.all([
    sb.from('settings').select('skin_type, focus').maybeSingle(),
    sb.from('checkins').select('*').in('day', days),
    sb.from('photos').select('day, angle, path').in('day', days),
    sb.from('products').select('name, category, started_on, stopped_on').order('created_at').limit(40),
  ])
  const failed = [s, c, ph, pr].find((r) => r.error)
  if (failed) return json({ error: failed.error!.message }, 500)
  const checkins = (c.data ?? []) as Record<string, unknown>[]
  const photos = (ph.data ?? []) as { day: string; angle: string; path: string }[]
  if (checkins.length < days.length) return json({ error: 'There’s no check-in for that day.' }, 404)

  // a day: every angle it has. A comparison: the chosen angle (else front, else any angle both days share).
  let picked: typeof photos
  let angle: string | null = null
  if (kind === 'day') picked = ANGLES.flatMap((a) => photos.filter((p) => p.angle === a).slice(0, 1))
  else {
    const both = ANGLES.filter((a) => days.every((d) => photos.some((p) => p.day === d && p.angle === a)))
    angle = body.angle && both.includes(body.angle) ? body.angle : both.includes('front') ? 'front' : both[0] ?? null
    picked = angle ? days.map((d) => photos.find((p) => p.day === d && p.angle === angle)!) : []
  }
  if (!picked.length) return json({ error: kind === 'compare' ? 'Both days need a photo from the same angle.' : 'Add a photo to this day first.' }, 400)

  const shots: Shot[] = []
  for (const p of picked) {
    const { data, error } = await sb.storage.from(BUCKET).download(p.path)
    if (error || !data) return json({ error: 'A photo couldn’t be opened.' }, 500)
    if (data.size > MAX_PHOTO) return json({ error: 'A photo is too large to look at.' }, 400)
    const TYPES: ImageType[] = ['image/jpeg', 'image/png', 'image/webp']
    const type = TYPES.find((t) => t === data.type) ?? 'image/jpeg'
    shots.push({ day: p.day, angle: p.angle, media_type: type, data: base64(new Uint8Array(await data.arrayBuffer())) })
  }

  const last = days[days.length - 1]
  const ctx: Context = {
    kind,
    skinType: (s.data?.skin_type as string | null) ?? null,
    focus: (s.data?.focus as string[] | null) ?? [],
    recorded: days.map((d): Recorded => {
      const r = checkins.find((x) => x.day === d)!
      return {
        day: d,
        overall: (r.overall as number | null) ?? null,
        levels: Object.fromEntries(METRICS.map((m) => [m, (r[m] as number | null) ?? null])),
        tags: (r.tags as string[] | null) ?? [],
        note: (r.note as string | null) ?? null,
        lighting: (r.lighting as string | null) ?? null,
      }
    }),
    products: ((pr.data ?? []) as { name: string; category: string; started_on: string | null; stopped_on: string | null }[])
      .filter((p) => (!p.started_on || p.started_on <= last) && (!p.stopped_on || p.stopped_on >= days[0]))
      .slice(0, 20)
      .map((p) => ({ name: p.name.slice(0, 80), category: p.category, since: p.started_on })),
  }

  // count it before Claude is asked; over the limit costs nothing
  let usage: Usage | null
  try {
    usage = await spend(who, 1)
  } catch (e) {
    console.error(e)
    return json({ error: 'Couldn’t check your AI looks just now. Try again in a moment.' }, 502)
  }
  if (!usage) return json({ error: `You’ve used this month’s ${capFor(who)} AI looks. They come back on the 1st.`, usage: await current(who) }, 429)

  // anything that goes wrong from here gives the look back
  try {
    const client = new Anthropic({ apiKey: KEY })
    const res = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      system: SYSTEM,
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
      messages: [{ role: 'user', content: content(ctx, shots) }],
      // if a safety check declines, the API retries on a fallback model inside the same call
      ...(FALLBACKS ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {}),
    })

    if (res.stop_reason === 'refusal' || res.stop_reason === 'max_tokens') {
      console.error('dewly-analyze stopped:', res.stop_reason, res.stop_details ?? '')
      await refund(who)
      return json({ error: 'The AI couldn’t look at these photos. Nothing was counted.' }, 502)
    }
    const block = res.content.find((b) => b.type === 'text')
    let raw: unknown = null
    try {
      raw = block && block.type === 'text' ? JSON.parse(block.text) : null
    } catch {
      raw = null
    }
    const result = clean(raw, kind)
    if (!result) {
      await refund(who)
      return json({ error: 'The AI’s answer didn’t come through. Nothing was counted.' }, 502)
    }

    const { data: saved, error } = await admin()
      .from('assessments')
      .insert({ user_id: who.id, kind, day: last, before_day: kind === 'compare' ? days[0] : null, angle, model: res.model.slice(0, 80), result })
      .select('*')
      .single()
    if (error) throw new Error(`save: ${error.message}`)
    return json({ assessment: saved, usage })
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) console.error('anthropic rate limit')
    else if (e instanceof Anthropic.APIError) console.error('anthropic', e.status, e.message)
    else console.error(e)
    await refund(who)
    return json({ error: 'The AI couldn’t look just now. Try again in a moment. Nothing was counted.' }, 502)
  }
})

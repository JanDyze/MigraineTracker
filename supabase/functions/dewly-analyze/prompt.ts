// What Dewly asks Claude, the shape it must answer in, and the clean-up of that answer before it is saved.
// Pure functions only, so they can be tested without Deno or the network.

export type Kind = 'day' | 'compare'
export type Topic = 'overall' | 'acne' | 'redness' | 'oiliness' | 'dryness' | 'texture' | 'pigmentation'
export type Look = 'calmer' | 'busier' | 'about the same' | 'visible' | 'faint' | 'not seen' | 'unclear'
export type Observation = { topic: Topic; look: Look; note: string }
export type Result = { summary: string; observations: Observation[]; your_notes: string; photo_quality: string; tips: string[] }

export const TOPICS: Topic[] = ['overall', 'acne', 'redness', 'oiliness', 'dryness', 'texture', 'pigmentation']
const DAY_LOOKS: Look[] = ['visible', 'faint', 'not seen', 'unclear']
const COMPARE_LOOKS: Look[] = ['calmer', 'busier', 'about the same', 'unclear']
const LEVELS = ['none', 'slight', 'some', 'marked', 'strong']
const OVERALL = ['', 'rough', 'so-so', 'okay', 'good', 'glowing']

/** The JSON schema Claude's answer is held to (structured outputs). */
export const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'observations', 'your_notes', 'photo_quality', 'tips'],
  properties: {
    summary: { type: 'string', description: 'One or two sentences: the overall picture.' },
    observations: {
      type: 'array',
      description: 'One entry per thing worth mentioning, at most one per topic, most notable first.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['topic', 'look', 'note'],
        properties: {
          topic: { type: 'string', enum: TOPICS },
          look: {
            type: 'string',
            enum: [...COMPARE_LOOKS, ...DAY_LOOKS.filter((l) => l !== 'unclear')],
            description: 'Comparing two days: calmer, busier, about the same or unclear. One day: visible, faint, not seen or unclear.',
          },
          note: { type: 'string', description: 'One or two sentences on what is visible, and where on the face.' },
        },
      },
    },
    your_notes: { type: 'string', description: 'How what you see sits beside the levels they recorded, in one or two sentences.' },
    photo_quality: { type: 'string', description: 'Light, angle, focus or distance that limits what can be said. Empty string if nothing does.' },
    tips: { type: 'array', items: { type: 'string' }, description: 'Up to three short, gentle, non-medical tips. May be empty.' },
  },
} as const

export const SYSTEM = `You are the photo companion inside Dewly, a skincare journal. Someone has asked you to look at photos of their own skin, either from one day or from two days to compare, and you also get the levels they recorded themselves. Describe what is visible, plainly and kindly, the way a friend with a good eye would, and set it beside what they recorded.

What you write is shown as an AI look, kept apart from their own notes, and it has to be safe to read on a hard skin day:

- Observations only. Don't diagnose, name medical conditions (such as rosacea, eczema, dermatitis, melasma or infections), guess at causes, or suggest medicines, prescriptions, procedures or specific products. If something looks like it may need a professional (a sudden change, a spot or mole that looks different, broken or weeping skin, swelling), say gently that a dermatologist is the right person to ask, without naming what it might be.
- Photos mislead. Light, angle, distance, camera processing and makeup all change how skin looks. When those differ between photos, say so and soften the comparison rather than calling it a change. If a photo is too dark, blurred or far away to read, or isn't skin at all, say that and don't invent observations.
- Their recorded levels are their own observations and stand on their own. Where a photo seems to differ, say what you see without correcting them.
- No judgement of looks, attractiveness or age. A busier stretch is normal, never a failure. Consistency matters more than perfect skin.
- Write to them as "you", in short sentences, without emoji or exclamation marks. Tips are about taking comparable photos, keeping up the journal, or being gentle with their skin, never about buying or changing products.`

export type Recorded = {
  day: string
  overall: number | null
  levels: Partial<Record<Exclude<Topic, 'overall'>, number | null>>
  tags: string[]
  note: string | null
  lighting: string | null
}
export type ImageType = 'image/jpeg' | 'image/png' | 'image/webp'
export type Shot = { day: string; angle: string; media_type: ImageType; data: string }
export type Context = {
  kind: Kind
  skinType: string | null
  focus: string[]
  recorded: Recorded[]
  products: { name: string; category: string; since: string | null }[]
}

const word = (v: number | null | undefined, list: string[]) => (v == null ? 'not recorded' : `${list[v] ?? v}`)

/** Their own records, as plain lines. Notes are cut to 400 characters. */
export function describe(ctx: Context): string {
  const lines: string[] = []
  if (ctx.skinType) lines.push(`Skin type they chose: ${ctx.skinType}.`)
  if (ctx.focus.length) lines.push(`What they watch most: ${ctx.focus.join(', ')}.`)
  for (const r of ctx.recorded) {
    lines.push('', `Recorded on ${r.day}:`)
    lines.push(`- overall: ${word(r.overall, OVERALL)}`)
    for (const t of TOPICS.slice(1) as Exclude<Topic, 'overall'>[]) if (r.levels[t] != null) lines.push(`- ${t}: ${word(r.levels[t], LEVELS)} (${r.levels[t]} of 4)`)
    if (r.lighting) lines.push(`- light: ${r.lighting}`)
    if (r.tags.length) lines.push(`- tags: ${r.tags.join(', ')}`)
    if (r.note) lines.push(`- their note: "${r.note.slice(0, 400).replace(/\s+/g, ' ')}"`)
  }
  if (ctx.products.length) {
    lines.push('', 'Products in their routine then:')
    for (const p of ctx.products) lines.push(`- ${p.name} (${p.category}${p.since ? `, since ${p.since}` : ''})`)
  }
  return lines.join('\n')
}

/** The user turn: each photo with its day and angle, then their records and the ask. */
export function content(ctx: Context, shots: Shot[]) {
  const ask =
    ctx.kind === 'compare'
      ? `Compare the photo from ${shots[0].day} (before) with the one from ${shots[shots.length - 1].day} (after). For each observation, use calmer, busier, about the same or unclear.`
      : `Look at the photos from ${shots[0].day}. For each observation, use visible, faint, not seen or unclear.`
  return [
    ...shots.flatMap((s) => [
      { type: 'text' as const, text: `Photo, ${s.angle}, ${s.day}:` },
      { type: 'image' as const, source: { type: 'base64' as const, media_type: s.media_type, data: s.data } },
    ]),
    { type: 'text' as const, text: `${describe(ctx)}\n\n${ask}` },
  ]
}

const text = (v: unknown, n: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, n) : '')

/** Claude's answer, held to the schema again and cut to size: the kind's looks only, one note per topic, 3 tips. */
export function clean(raw: unknown, kind: Kind): Result | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const looks = kind === 'compare' ? COMPARE_LOOKS : DAY_LOOKS
  const seen = new Set<string>()
  const observations: Observation[] = []
  for (const o of Array.isArray(r.observations) ? r.observations : []) {
    if (!o || typeof o !== 'object') continue
    const { topic, look, note } = o as Record<string, unknown>
    if (!TOPICS.includes(topic as Topic) || seen.has(topic as string)) continue
    const n = text(note, 400)
    if (!n) continue
    seen.add(topic as string)
    observations.push({ topic: topic as Topic, look: looks.includes(look as Look) ? (look as Look) : 'unclear', note: n })
  }
  const summary = text(r.summary, 400)
  if (!summary) return null
  return {
    summary,
    observations: observations.slice(0, TOPICS.length),
    your_notes: text(r.your_notes, 400),
    photo_quality: text(r.photo_quality, 300),
    tips: (Array.isArray(r.tips) ? r.tips : []).map((t) => text(t, 200)).filter(Boolean).slice(0, 3),
  }
}

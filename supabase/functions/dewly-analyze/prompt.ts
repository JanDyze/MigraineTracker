// What Dewly asks Claude (reading a label photo, looking a product up online, arranging a routine), the shapes it
// must answer in, and the clean-up of those answers.
// Pure functions only, so they can be tested without Deno or the network.

export const CATEGORIES = ['cleanser', 'toner', 'serum', 'moisturizer', 'sunscreen', 'treatment', 'exfoliant', 'mask', 'oil', 'eye', 'lip', 'other'] as const
export type Category = (typeof CATEGORIES)[number]
export type ImageType = 'image/jpeg' | 'image/png' | 'image/webp'
export type Shot = { media_type: ImageType; data: string }

/** What the app fills in. Empty strings mean "couldn't read it". */
export type Filled = { found: boolean; name: string; brand: string; category: Category; size: string; ingredients: string; notes: string }

/** The JSON schema Claude's answer is held to (structured outputs). */
export const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['found', 'name', 'brand', 'category', 'size', 'ingredients', 'notes'],
  properties: {
    found: { type: 'boolean', description: 'True if the photos show a skincare or personal care product whose label can be read at least in part.' },
    name: { type: 'string', description: 'The product name as printed, without the brand. Empty if unreadable.' },
    brand: { type: 'string', description: 'The brand as printed. Empty if unreadable.' },
    category: { type: 'string', enum: CATEGORIES, description: 'The closest kind. eye = eye cream or eye product; lip = lip care; treatment = targeted treatments such as spot or retinoid products.' },
    size: { type: 'string', description: 'Amount as printed, such as "30 ml" or "50 g". Empty if not shown.' },
    ingredients: { type: 'string', description: 'The full ingredient list exactly as printed, comma separated, only if it is visible. Empty otherwise; never guess.' },
    notes: { type: 'string', description: 'A few short facts printed on the pack that help someone use it: SPF, main actives with their percentage, period after opening (such as 12M), AM or PM directions. One line. Empty if none.' },
  },
} as const

export const SYSTEM = `You read photos of skincare products for Dewly, a simple tracker of the products someone owns and their routine. Read what is printed on the packaging and fill in the fields. Copy names, sizes and ingredients exactly as printed, in the language printed. Never guess ingredients or facts that aren't visible: leave those fields empty. If several photos are given, they show the same product from different sides. If the photos don't show a product, or nothing can be read, set found to false.`

/** The user turn: the photos, then the ask. */
export function content(shots: Shot[]) {
  return [
    ...shots.map((s) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: s.media_type, data: s.data } })),
    { type: 'text' as const, text: shots.length > 1 ? 'These photos show one product. Fill in its details.' : 'Fill in this product’s details.' },
  ]
}

const text = (v: unknown, n: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, n) : '')

/** Claude's answer, held to the schema again and cut to what the database accepts. */
export function clean(raw: unknown): Filled | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const name = text(r.name, 80)
  return {
    found: r.found === true && name.length > 0,
    name,
    brand: text(r.brand, 60),
    category: CATEGORIES.includes(r.category as Category) ? (r.category as Category) : 'other',
    size: text(r.size, 40),
    ingredients: text(r.ingredients, 4000),
    notes: text(r.notes, 300),
  }
}

// ───────────────────────────────────────────── looking a product up online

export const LOOKUP_SYSTEM = `You look up skincare products online for Dewly, a simple tracker of the products someone owns. You get what is already known about one product (often its name and brand from a photo of the pack). Search the web for that exact product, preferring the brand's own site, then large retailers, and fill in what is missing: the full ingredient list exactly as published, the kind of product, the size, and a few facts printed on or published for the pack (SPF, main actives with their percentage, period after opening, AM or PM use). If the product exists in several sizes or versions, use the one that matches what is known. Never invent anything: if you can't find the product with confidence, set found to false. When you are done, call submit_product once with what you found.`

/** The tool Claude calls with its findings (strict, so the input always matches). */
export const LOOKUP_TOOL = {
  name: 'submit_product',
  description: 'Submit what was found online about the product. Call this exactly once, at the end.',
  strict: true,
  input_schema: {
    type: 'object',
    additionalProperties: false,
    required: ['found', 'name', 'brand', 'category', 'size', 'ingredients', 'notes', 'source_url', 'image_url'],
    properties: {
      ...SCHEMA.properties,
      found: { type: 'boolean', description: 'True only if this exact product was found online with confidence.' },
      ingredients: { type: 'string', description: 'The full ingredient list as published, comma separated. Empty if not found.' },
      source_url: { type: 'string', description: 'The page the details came from (the brand’s product page if possible). Empty if none.' },
      image_url: { type: 'string', description: 'A direct link to a photo of the product (a .jpg, .png or .webp address) seen on that page, if any. Empty otherwise.' },
    },
  },
} as const

export type Known = { name: string; brand: string; size: string }
export type Found = Filled & { source_url: string; image_url: string }

/** The ask for a lookup: what is already known. */
export function lookupAsk(k: Known): string {
  const parts = [`Name: ${k.name}`, k.brand ? `Brand: ${k.brand}` : '', k.size ? `Size: ${k.size}` : ''].filter(Boolean)
  return `Find this skincare product online and fill in its details.\n${parts.join('\n')}`
}

const https = (v: unknown) => {
  const s = text(v, 500)
  try {
    return s && new URL(s).protocol === 'https:' ? s : ''
  } catch {
    return ''
  }
}

/** Claude's findings, cleaned like a photo read, with the two links checked to be https. */
export function cleanFound(raw: unknown): Found | null {
  const base = clean(raw)
  if (!base) return null
  const r = raw as Record<string, unknown>
  return { ...base, source_url: https(r.source_url), image_url: https(r.image_url) }
}

// ───────────────────────────────────────────── building a routine from the shelf

export type ShelfItem = { id: string; name: string; brand: string | null; category: Category; notes: string | null; ingredients: string | null }
export type RoutineStep = { slot: 'am' | 'pm'; label: string; product_id: string; days: number[] }
export type Routine = { steps: RoutineStep[]; summary: string }

export const ROUTINE_SYSTEM = `You arrange someone's own skincare products into a simple morning and evening routine for Dewly, a tracker. Use only the products listed, each where it belongs, and leave out ones that don't fit a daily routine. Give each step a short label such as Cleanse, Tone, Vitamin C, Serum, Retinal, Exfoliate, Moisturize, Eye cream, Sunscreen or Lip mask.

Follow the usual order: cleanse, tone, then treatments and serums from thinnest to thickest, eye care, moisturizer, face oil, and sunscreen last in the morning. Sunscreen is morning only. Vitamin C goes in the morning. Retinoids (retinol, retinal, tretinoin, adapalene) are evening only, start on two or three non-consecutive nights, and never on the same nights as exfoliating acids. Exfoliants go on one or two evenings a week; masks once a week. A product can appear in both routines when it suits both, such as a cleanser or moisturizer.

Days are numbers, 0 for Sunday through 6 for Saturday; every day is [0,1,2,3,4,5,6]. The summary is one plain sentence describing the routine, without advice or medical claims.`

/** The routine's answer shape, with the product ids limited to the shelf ('' = a step with no product). */
export function routineSchema(ids: string[]) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['steps', 'summary'],
    properties: {
      summary: { type: 'string' },
      steps: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['slot', 'label', 'product_id', 'days'],
          properties: {
            slot: { type: 'string', enum: ['am', 'pm'] },
            label: { type: 'string' },
            product_id: { type: 'string', enum: [...ids, ''] },
            days: { type: 'array', items: { type: 'integer', enum: [0, 1, 2, 3, 4, 5, 6] } },
          },
        },
      },
    },
  }
}

/** The shelf as lines for the ask. Ingredients are cut to the first 300 characters. */
export function routineAsk(items: ShelfItem[]): string {
  return [
    'My products:',
    ...items.map((p) =>
      `- id ${p.id}: ${p.name}${p.brand ? ` (${p.brand})` : ''}, ${p.category}${p.notes ? `; ${p.notes.slice(0, 200)}` : ''}${p.ingredients ? `; ingredients: ${p.ingredients.slice(0, 300)}` : ''}`),
    '',
    'Arrange them into my morning and evening routine.',
  ].join('\n')
}

/** The routine, checked again: known products only, at most 10 steps a slot, sensible days. */
export function cleanRoutine(raw: unknown, ids: string[]): Routine | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const steps: RoutineStep[] = []
  for (const s of Array.isArray(r.steps) ? r.steps : []) {
    if (!s || typeof s !== 'object') continue
    const { slot, label, product_id, days } = s as Record<string, unknown>
    if (slot !== 'am' && slot !== 'pm') continue
    const l = text(label, 60)
    if (!l) continue
    const pid = typeof product_id === 'string' && ids.includes(product_id) ? product_id : ''
    const d = [...new Set((Array.isArray(days) ? days : []).filter((x): x is number => Number.isInteger(x) && x >= 0 && x <= 6))].sort()
    if (steps.filter((x) => x.slot === slot).length >= 10) continue
    steps.push({ slot, label: l, product_id: pid, days: d.length ? d : [0, 1, 2, 3, 4, 5, 6] })
  }
  if (!steps.length) return null
  return { steps, summary: text(r.summary, 300) }
}

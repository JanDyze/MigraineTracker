// deno test supabase/functions/dewly-analyze/prompt.test.ts
import { assert, assertEquals } from 'jsr:@std/assert@1'
import { clean, content, describe, type Context } from './prompt.ts'

const ctx: Context = {
  kind: 'compare',
  skinType: 'combination',
  focus: ['acne', 'redness'],
  recorded: [
    { day: '2026-11-01', overall: 2, levels: { acne: 3, redness: 2 }, tags: ['poor-sleep'], note: 'flare\non chin', lighting: 'indoor' },
    { day: '2026-12-01', overall: 4, levels: { acne: 1, redness: 1 }, tags: [], note: null, lighting: 'daylight' },
  ],
  products: [{ name: 'Niacinamide serum', category: 'serum', since: '2026-11-10' }],
}

Deno.test('describe: their records as words, notes on one line', () => {
  const d = describe(ctx)
  assert(d.includes('overall: so-so'))
  assert(d.includes('acne: marked (3 of 4)'))
  assert(d.includes('"flare on chin"'))
  assert(d.includes('Niacinamide serum (serum, since 2026-11-10)'))
  assert(!d.includes('dryness'))
})

Deno.test('content: each photo labelled, then the ask', () => {
  const c = content(ctx, [
    { day: '2026-11-01', angle: 'front', media_type: 'image/jpeg', data: 'AAA' },
    { day: '2026-12-01', angle: 'front', media_type: 'image/jpeg', data: 'BBB' },
  ])
  assertEquals(c.length, 5)
  assertEquals(c[1].type, 'image')
  const last = c[4]
  assert(last.type === 'text' && last.text.includes('2026-11-01 (before)') && last.text.includes('calmer, busier'))
})

Deno.test('clean: keeps the kind’s looks, one note per topic, three tips', () => {
  const r = clean({
    summary: '  Calmer   overall. ',
    observations: [
      { topic: 'acne', look: 'calmer', note: 'Fewer spots on the chin.' },
      { topic: 'acne', look: 'busier', note: 'duplicate' },
      { topic: 'redness', look: 'visible', note: 'A day look in a comparison.' },
      { topic: 'rosacea', look: 'busier', note: 'not a topic' },
      { topic: 'texture', look: 'same', note: '' },
    ],
    your_notes: 'Matches what you recorded.',
    photo_quality: '',
    tips: ['a', 'b', 'c', 'd'],
  }, 'compare')!
  assertEquals(r.summary, 'Calmer overall.')
  assertEquals(r.observations.map((o) => `${o.topic}:${o.look}`), ['acne:calmer', 'redness:unclear'])
  assertEquals(r.tips.length, 3)
})

Deno.test('clean: nothing usable is null', () => {
  assertEquals(clean(null, 'day'), null)
  assertEquals(clean({ summary: '', observations: [] }, 'day'), null)
})

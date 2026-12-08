import { describe, expect, it } from 'vitest'
import { baseData, fakeDb, tx } from './testing.ts'

describe('list_entries compact', () => {
  it('gives each entry only the short fields', async () => {
    const d = baseData()
    d.places.push({ id: 'pl-sm', name: 'SM', note: null })
    d.transactions.push(tx({ id: 't1', place_id: 'pl-sm', note: 'Lunch', details: 'a long story', items: [{ name: 'Rice', amount: 50, category_id: null }] }))
    const { call } = fakeDb(d)
    const r = await call('list_entries', { compact: true })
    expect(r.entries).toEqual([{ id: 't1', date: '2026-12-01', kind: 'expense', amount: 100, note: 'Lunch', category: 'Food', place: 'SM' }])
  })
  it('allows up to 500 entries compact, 200 otherwise', async () => {
    const d = baseData()
    for (let i = 0; i < 300; i++) d.transactions.push(tx({ id: `t${i}` }))
    const { call } = fakeDb(d)
    const compact = await call('list_entries', { compact: true, limit: 500 })
    expect(compact.entries).toHaveLength(300)
    expect(compact.truncated).toBe(false)
    const full = await call('list_entries', { limit: 500 })
    expect(full.entries).toHaveLength(200)
    expect(full.truncated).toBe(true)
  })
})

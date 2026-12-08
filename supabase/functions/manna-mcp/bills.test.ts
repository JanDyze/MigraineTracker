import { describe, expect, it } from 'vitest'
import { TODAY, fakeDb } from './testing.ts'

describe('list_bills', () => {
  it('reports today and the bills due', async () => {
    const { call } = fakeDb()
    const r = await call('list_bills')
    expect(r.today).toBe(TODAY)
    expect(r.bills.map((b: { title: string }) => b.title)).toEqual(['Meralco'])
  })
})

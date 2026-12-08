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

describe('list_entries compact bill', () => {
  it('shows the bill title of a linked entry', async () => {
    const d = baseData()
    d.transactions.push(tx({ id: 't1', recurring_id: 'bill-meralco' }))
    const { call } = fakeDb(d)
    const r = await call('list_entries', { compact: true })
    expect(r.entries[0].bill).toBe('Meralco')
  })
})

describe('update_entries', () => {
  const two = () => {
    const d = baseData()
    d.transactions.push(tx({ id: 't1', amount: 300 }), tx({ id: 't2', amount: 90 }))
    return d
  }
  it('gives several entries their own items in one call', async () => {
    const { call, data } = fakeDb(two())
    const r = await call('update_entries', {
      changes: [
        { id: 't1', items: [{ name: 'Rice', amount: 200 }, { name: 'Eggs', amount: 100 }] },
        { id: 't2', items: [{ name: 'Coke', amount: 90 }], place: 'Mini Stop' },
      ],
    })
    expect(r).toMatchObject({ entries: 2, changed: 2, already_so: 0, added: ['place "Mini Stop"'] })
    expect(data.transactions.find((t) => t.id === 't1')!.items).toHaveLength(2)
    expect(data.transactions.find((t) => t.id === 't2')!.place_id).toBe(data.places[0].id)
  })
  it('reports changed fields by the argument names Claude uses', async () => {
    const d = two()
    d.transactions[0].day_order = 3
    const { call } = fakeDb(d)
    const r = await call('update_entries', { changes: [{ id: 't1', date: '2026-11-30', bill: 'Meralco', note: 'x' }] })
    expect(r.changed).toBe(1)
    expect([...r.results[0].changed].sort()).toEqual(['bill', 'date', 'note'])
  })
  it('saves nothing when one change is wrong', async () => {
    const { call, data } = fakeDb(two())
    await expect(call('update_entries', { changes: [{ id: 't1', person: 'Mike', note: 'Dinner' }, { id: 't2', category: 'Nope' }] }))
      .rejects.toThrow(/Change 2 \(t2\): No expense category called "Nope".*Nothing was saved\./)
    expect(data.transactions.find((t) => t.id === 't1')!.note).toBeNull()
    expect(data.people).toHaveLength(0)
  })
  it('refuses the same entry twice', async () => {
    const { call } = fakeDb(two())
    await expect(call('update_entries', { changes: [{ id: 't1', note: 'a' }, { id: 't1', note: 'b' }] })).rejects.toThrow(/Change 2 \(t1\).*already in the list/)
  })
  it('counts entries that were already so', async () => {
    const { call } = fakeDb(two())
    const r = await call('update_entries', { changes: [{ id: 't1', note: '' }] })
    expect(r).toMatchObject({ entries: 1, changed: 0, already_so: 1 })
  })
  it('update_entry still adds a new place and reports balances', async () => {
    const { call } = fakeDb(two())
    const r = await call('update_entry', { id: 't1', place: 'SM', amount: 150 })
    expect(r.after).toMatchObject({ place: 'SM', amount: 150 })
    expect(r.added).toEqual(['place "SM"'])
    expect(r.balances_now).toEqual({ Wallet: 760 })
  })
})

describe('more than one person', () => {
  it('add_entry saves the other people, adding new names once', async () => {
    const { call, data } = fakeDb()
    const r = await call('add_entry', { kind: 'expense', amount: 1500, account: 'Wallet', category: 'Food', person: 'Mike', with_people: ['MJ', 'mike'] })
    const id = (name: string) => data.people.find((p) => p.name === name)!.id
    expect(data.transactions[0]).toMatchObject({ person_id: id('Mike'), with_people: [id('MJ')] })
    expect(r.recorded.with_people).toEqual(['MJ'])
    expect(r.added).toEqual(['person "Mike"', 'person "MJ"'])
  })
  it('update_entries sets and clears them, and list_entries finds the entry by any of its people', async () => {
    const d = baseData()
    d.transactions.push(tx({ id: 't1', amount: 1500 }))
    const { call, data } = fakeDb(d)
    await call('update_entries', { changes: [{ id: 't1', person: 'Mike', with_people: ['MJ'] }] })
    expect(data.transactions[0].with_people).toHaveLength(1)
    const found = await call('list_entries', { person: 'MJ', compact: true })
    expect(found.entries).toEqual([expect.objectContaining({ id: 't1', person: 'Mike', with_people: ['MJ'] })])
    await call('update_entry', { id: 't1', with_people: [] })
    expect(data.transactions[0].with_people).toEqual([])
  })
  it('update_entries counts clearing as a change', async () => {
    const d = baseData()
    d.people.push({ id: 'p1', name: 'MJ', note: null } as never)
    d.transactions.push(tx({ id: 't1', with_people: ['p1'] }))
    const { call, data } = fakeDb(d)
    const r = await call('update_entries', { changes: [{ id: 't1', with_people: [] }] })
    expect(r.changed).toBe(1)
    expect(r.results[0].changed).toEqual(['with_people'])
    expect(data.transactions[0].with_people).toEqual([])
  })
  const mikeAndMJ = () => {
    const d = baseData()
    d.people.push({ id: 'p-mike', name: 'Mike', note: null } as never, { id: 'p-mj', name: 'MJ', note: null } as never)
    d.transactions.push(tx({ id: 't1', person_id: 'p-mike', with_people: ['p-mj'] }))
    return d
  }
  it('update_entry: naming someone already in with_people as the person drops them from it', async () => {
    const { call, data } = fakeDb(mikeAndMJ())
    await call('update_entry', { id: 't1', person: 'MJ' })
    expect(data.transactions[0]).toMatchObject({ person_id: 'p-mj', with_people: [] })
  })
  it('update_entry: clearing the person moves the next one up', async () => {
    const { call, data } = fakeDb(mikeAndMJ())
    await call('update_entry', { id: 't1', person: '' })
    expect(data.transactions[0]).toMatchObject({ person_id: 'p-mj', with_people: [] })
  })
  it('add_entry: with_people without a person makes the first one the person', async () => {
    const { call, data } = fakeDb()
    const r = await call('add_entry', { kind: 'expense', amount: 100, account: 'Wallet', category: 'Food', with_people: ['MJ'] })
    expect(data.transactions[0].person_id).toBe(data.people[0].id)
    expect(data.transactions[0].with_people ?? []).toEqual([])
    expect(r.recorded.person).toBe('MJ')
    expect(r.recorded.with_people).toBeUndefined()
  })
  it('tag_entries: setting the person drops them from with_people', async () => {
    const { call, data } = fakeDb(mikeAndMJ())
    await call('tag_entries', { ids: ['t1'], person: 'MJ' })
    expect(data.transactions[0]).toMatchObject({ person_id: 'p-mj', with_people: [] })
  })
  it('update_entries: a note-only change on an entry with no people writes neither field', async () => {
    const d = baseData()
    d.transactions.push(tx({ id: 't1' }))
    const { call, data } = fakeDb(d)
    const r = await call('update_entries', { changes: [{ id: 't1', note: 'x' }] })
    expect(r.results[0].changed).toEqual(['note'])
    expect(data.transactions[0].person_id ?? null).toBeNull()
    expect(data.transactions[0].with_people ?? null).toBeNull()
  })
})

describe('items without a price', () => {
  it('saves a named item with no amount, with its quantity, and only priced items count', async () => {
    const { call, data } = fakeDb()
    const r = await call('add_entry', { kind: 'expense', amount: 100, account: 'Wallet', category: 'Food', items: [{ name: 'Utensils' }, { name: 'Coke', qty: 2, amount: 100 }] })
    expect(data.transactions[0].items).toEqual([{ name: 'Utensils', amount: null, category_id: null }, { name: 'Coke', amount: 100, qty: 2, category_id: null }])
    expect(r.recorded.items).toEqual([{ name: 'Utensils' }, { name: 'Coke', amount: 100, qty: 2 }])
    const report = await call('spending_report')
    expect(report.spent).toBe(100)
  })
  it('still refuses priced items that add up to more than the amount', async () => {
    const { call } = fakeDb()
    await expect(call('add_entry', { kind: 'expense', amount: 50, account: 'Wallet', items: [{ name: 'Utensils' }, { name: 'Coke', amount: 60 }] })).rejects.toThrow(/add up to 60/)
  })
})

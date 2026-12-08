import { describe, expect, it } from 'vitest'
import { ACC, BILL, CAT, TODAY, baseData, fakeDb, tx } from './testing.ts'

describe('list_bills', () => {
  it('reports today and the bills due', async () => {
    const { call } = fakeDb()
    const r = await call('list_bills')
    expect(r.today).toBe(TODAY)
    expect(r.bills.map((b: { title: string }) => b.title)).toEqual(['Meralco'])
  })
})

describe('linking entries to bills', () => {
  const withEntry = (p: Parameters<typeof tx>[0] = { id: 't1' }) => {
    const d = baseData()
    d.recurring[0].payments_left = 3
    d.transactions.push(tx({ amount: 1850, category_id: CAT.bills, account_id: ACC.gcash, ...p }))
    return d
  }
  it('pay_bill adopts an entry and moves the bill on', async () => {
    const { call, data } = fakeDb(withEntry())
    const r = await call('pay_bill', { bill: BILL, entry: 't1' })
    expect(data.transactions).toHaveLength(1)
    expect(data.transactions[0]).toMatchObject({ recurring_id: BILL, note: 'Meralco' })
    expect(data.recurring[0]).toMatchObject({ next_due: '2027-01-06', payments_left: 2 })
    expect(r).toMatchObject({ was_due: '2026-12-06', next_due: '2027-01-06', payments_left: 2 })
  })
  it('pay_bill keeps the entry\'s own note', async () => {
    const { call, data } = fakeDb(withEntry({ id: 't1', note: 'Kuryente Nov' }))
    await call('pay_bill', { bill: BILL, entry: 't1' })
    expect(data.transactions[0].note).toBe('Kuryente Nov')
  })
  it('pay_bill refuses an entry of another kind, or one already linked', async () => {
    const income = fakeDb(withEntry({ id: 't1', kind: 'income', category_id: CAT.salary }))
    await expect(income.call('pay_bill', { bill: BILL, entry: 't1' })).rejects.toThrow(/"Meralco" is a bill \(expense\); this entry is income/)
    const linked = fakeDb(withEntry({ id: 't1', recurring_id: BILL }))
    await expect(linked.call('pay_bill', { bill: BILL, entry: 't1' })).rejects.toThrow(/already a payment of "Meralco"/)
  })
  it('pay_bill with an entry takes no amount, account or date', async () => {
    const { call } = fakeDb(withEntry())
    await expect(call('pay_bill', { bill: BILL, entry: 't1', amount: 100 })).rejects.toThrow(/leave out account, amount, date and history_only/)
  })
  it('update_entry links and unlinks without moving the bill', async () => {
    const { call, data } = fakeDb(withEntry())
    await call('update_entry', { id: 't1', bill: 'Meralco' })
    expect(data.transactions[0].recurring_id).toBe(BILL)
    expect(data.recurring[0]).toMatchObject({ next_due: '2026-12-06', payments_left: 3 })
    await call('update_entry', { id: 't1', bill: '' })
    expect(data.transactions[0].recurring_id).toBeNull()
  })
})

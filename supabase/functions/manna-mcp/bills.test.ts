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
    expect(r.linked).toMatchObject({ id: 't1' })
    expect(r.recorded).toBeUndefined()
  })
  it('pay_bill with an entry ignores history_only false and empty strings', async () => {
    const { call } = fakeDb(withEntry())
    await call('pay_bill', { bill: BILL, entry: 't1', history_only: false, account: '', date: '' })
  })
  it('pay_bill still records a new entry under recorded', async () => {
    const { call } = fakeDb(withEntry())
    const r = await call('pay_bill', { bill: BILL })
    expect(r.recorded).toBeDefined()
    expect(r.linked).toBeUndefined()
  })
  it('pay_bill tells how to move the bill on when the entry is already its payment', async () => {
    const linked = fakeDb(withEntry({ id: 't1', recurring_id: BILL }))
    await expect(linked.call('pay_bill', { bill: BILL, entry: 't1' })).rejects.toThrow(/unlink it first \(update_entry with bill: ""\) and call pay_bill with entry again, or set next_due with update_bill\.$/)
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

describe('finished bills and skipping', () => {
  it('add_bill with payments_left 0 saves a finished bill', async () => {
    const { call, data } = fakeDb()
    const r = await call('add_bill', { title: 'Burgman', amount: 9000, next_due: '2026-12-15', payments_left: 0, category: 'Transport' })
    expect(data.recurring.at(-1)).toMatchObject({ title: 'Burgman', active: false, payments_left: 0 })
    expect(r.added.status).toBe('fully paid')
    expect(r.finished).toMatch(/never reminds/)
  })
  it('skip_bill moves to the next date without an entry or a count-down', async () => {
    const d = baseData()
    d.recurring[0].payments_left = 3
    const { call, data } = fakeDb(d)
    const r = await call('skip_bill', { bill: 'Meralco' })
    expect(r.skipped).toBe('2026-12-06')
    expect(r.bill.next_due).toBe('2027-01-06')
    expect(data.recurring[0]).toMatchObject({ next_due: '2027-01-06', payments_left: 3 })
    expect(data.transactions).toHaveLength(0)
  })
  it('skip_bill refuses a paused or finished bill', async () => {
    const paused = baseData()
    paused.recurring[0].active = false
    await expect(fakeDb(paused).call('skip_bill', { bill: 'Meralco' })).rejects.toThrow(/paused/)
    const done = baseData()
    Object.assign(done.recurring[0], { active: false, payments_left: 0 })
    await expect(fakeDb(done).call('skip_bill', { bill: 'Meralco' })).rejects.toThrow(/fully paid/)
  })
})

describe('Loan payments', () => {
  it('a new bill that ends goes under Loan payments when no category is given', async () => {
    const d = baseData()
    d.categories.push({ id: 'cat-loans', name: 'Loan payments', kind: 'expense', icon: 'coins', sort: 3, archived: false })
    const { call, data } = fakeDb(d)
    await call('add_bill', { title: 'Burgman', amount: 9000, next_due: '2026-12-15', payments_left: 3 })
    expect(data.recurring.at(-1)!.category_id).toBe('cat-loans')
  })
})

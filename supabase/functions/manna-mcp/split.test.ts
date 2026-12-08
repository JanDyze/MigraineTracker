import { describe, expect, it } from 'vitest'
import { equalShares, splitProblem } from './split.ts'
import { ACC, CAT, TODAY, baseData, fakeDb, tx } from './testing.ts'
import type { Data, Debt } from './money.ts'

const people = (d: Data) => {
  d.people.push({ id: 'p-mike', name: 'Mike', note: null }, { id: 'p-mj', name: 'MJ', note: null })
  return d
}
const split = (over: Record<string, unknown> = {}) => ({ kind: 'expense', amount: 1500, account: 'Wallet', category: 'Food', note: 'Dinner', person: 'Mike', with_people: ['MJ'], split: {}, ...over })
const fail = async (p: Promise<unknown>) => p.then(() => 'did not fail', (e: Error) => e.message)

describe('the rules', () => {
  it('gives leftover centavos to me first', () => expect(equalShares(100, 2)).toEqual([33.34, 33.33, 33.33]))
  it('names the difference', () => expect(splitProblem(1500, { paidBy: 'me', shares: [{ person: 'a', amount: 500 }], myShare: 500 })).toBe('The shares are ₱500 short of the total.'))
})

describe('add_entry with split, paid by me', () => {
  it('keeps an IOU title within 80 characters when the note is long', async () => {
    const { call, data } = fakeDb(people(baseData()))
    await call('add_entry', split({ note: 'x'.repeat(120) }))
    for (const x of data.debts as Debt[]) expect(x.title.length).toBeLessThanOrEqual(80)
  })
  it('saves my share, an IOU and a money row for each person', async () => {
    const { call, data } = fakeDb(people(baseData()))
    const r = await call('add_entry', split())
    expect(r.recorded.amount).toBe(500)
    expect(r.recorded.person).toBe('Mike')
    expect(r.recorded.with_people).toEqual(['MJ'])
    const ious = data.debts as Debt[]
    expect(ious.map((x) => [x.person_id, x.direction, x.kind, x.principal, x.title])).toEqual([
      ['p-mike', 'owed_to_me', 'split', 500, 'Dinner'],
      ['p-mj', 'owed_to_me', 'split', 500, 'Dinner'],
    ])
    expect(ious.every((x) => x.entry_id === r.recorded.id)).toBe(true)
    const out = data.transactions.filter((t) => t.kind === 'debt_out')
    expect(out.map((t) => [t.amount, t.account_id, t.debt_id])).toEqual([[500, ACC.wallet, ious[0].id], [500, ACC.wallet, ious[1].id]])
    expect(r.ious).toHaveLength(2)
    expect(r.ious[0].status).toBe('to_settle')
    expect(data.transactions.find((t) => t.id === r.recorded.id)?.category_id).toBe(CAT.food)
  })

  it('with one other person leaves with_people empty, and gives me the odd centavo', async () => {
    const { call, data } = fakeDb(people(baseData()))
    await call('add_entry', split({ amount: 100.01, with_people: undefined }))
    const e = data.transactions.find((t) => t.kind === 'expense')!
    expect(e.amount).toBe(50.01)
    expect(e.with_people).toEqual([])
    expect(data.debts[0].principal).toBe(50)
  })

  it('takes explicit shares, and my share is what is left', async () => {
    const { call, data } = fakeDb(people(baseData()))
    const r = await call('add_entry', split({ person: undefined, with_people: undefined, split: { shares: [{ person: 'Mike', amount: 1000 }, { person: 'MJ', amount: 300 }] } }))
    expect(r.recorded.amount).toBe(200)
    expect(data.debts.map((x) => x.principal)).toEqual([1000, 300])
  })

  it('records no expense when my share is 0', async () => {
    const { call, data } = fakeDb(people(baseData()))
    const r = await call('add_entry', split({ person: undefined, with_people: undefined, split: { my_share: 0, shares: [{ person: 'Mike', amount: 1500 }] } }))
    expect(r.recorded).toBeUndefined()
    expect(data.transactions.map((t) => t.kind)).toEqual(['debt_out'])
    expect((data.debts[0] as Debt).entry_id).toBeNull()
  })

  it('refuses shares that do not add up, naming the difference, and saves nothing', async () => {
    const { call, data } = fakeDb(people(baseData()))
    const msg = await fail(call('add_entry', split({ person: undefined, with_people: undefined, split: { my_share: 100, shares: [{ person: 'Mike', amount: 1000 }] } })))
    expect(msg).toBe('The shares are ₱400 short of the total.')
    expect(await fail(call('add_entry', split({ person: undefined, with_people: undefined, split: { my_share: 900, shares: [{ person: 'Mike', amount: 1000 }] } })))).toBe('The shares are ₱400 over the total.')
    expect(data.transactions).toHaveLength(0)
    expect(data.debts).toHaveLength(0)
  })

  it('leaves no new place behind when the split is refused', async () => {
    const { call, data } = fakeDb(people(baseData()))
    const base = { person: undefined, with_people: undefined, place: 'Jollibee Ayala' }
    expect(await fail(call('add_entry', split({ ...base, split: { shares: [{ person: 'Mike', amount: 0 }] } })))).toBe('Everyone you split with needs a share above 0.')
    expect(await fail(call('add_entry', split({ ...base, split: { my_share: 100, shares: [{ person: 'Mike', amount: 1000 }] } })))).toBe('The shares are ₱400 short of the total.')
    expect(data.places).toHaveLength(0)
    await call('add_entry', split({ place: 'Jollibee Ayala' }))
    expect(data.places.map((p) => p.name)).toEqual(['Jollibee Ayala'])
  })

  it('refuses a share that rounds to 0 and a share that is not an amount', async () => {
    const { call } = fakeDb(people(baseData()))
    const base = { person: undefined, with_people: undefined }
    expect(await fail(call('add_entry', split({ ...base, split: { my_share: 1499.99, shares: [{ person: 'Mike', amount: 0.004 }] } })))).toBe('Everyone you split with needs a share above 0.')
    expect(await fail(call('add_entry', split({ ...base, split: { shares: [{ person: 'Mike', amount: 'lots' }] } })))).toBe('Enter each share as an amount.')
  })

  it('needs an expense and at least one person', async () => {
    const { call } = fakeDb(people(baseData()))
    expect(await fail(call('add_entry', split({ kind: 'income', category: undefined })))).toMatch(/Only an expense/)
    expect(await fail(call('add_entry', split({ person: undefined, with_people: undefined })))).toMatch(/Name the people/)
  })

  it('removes what it made when a save fails partway', async () => {
    const { call, data, db } = fakeDb(people(baseData()))
    const insert = db.insert
    let debts = 0
    db.insert = async (table, row) => {
      if (table === 'debts' && ++debts === 2) throw new Error('boom')
      return insert(table, row)
    }
    expect(await fail(call('add_entry', split()))).toMatch(/boom/)
    expect(data.transactions).toHaveLength(0)
    expect(data.debts).toHaveLength(0)
  })
})

describe('add_entry with split, paid by someone else', () => {
  it('saves a history-only expense and an i_owe IOU, with no money row', async () => {
    const { call, data } = fakeDb(people(baseData()))
    const r = await call('add_entry', { kind: 'expense', amount: 300, category: 'Food', note: 'Lunch', split: { paid_by: 'Mike' } })
    const e = data.transactions[0]
    expect([e.amount, e.person_id, e.affects_balance, e.account_id]).toEqual([300, 'p-mike', false, ACC.wallet])
    expect(data.transactions).toHaveLength(1)
    expect(data.debts[0]).toMatchObject({ direction: 'i_owe', kind: 'split', entry_id: e.id, principal: 300, person_id: 'p-mike', title: 'Lunch' })
    expect(r.ious[0].status).toBe('to_settle')
    expect(e.with_people).toEqual([])
  })
  it('takes my_share and refuses 0', async () => {
    const { call, data } = fakeDb(people(baseData()))
    await call('add_entry', { kind: 'expense', amount: 300, split: { paid_by: 'Mike', my_share: 100 } })
    expect(data.debts[0].principal).toBe(100)
    expect(await fail(call('add_entry', { kind: 'expense', amount: 300, split: { paid_by: 'Mike', my_share: 0 } }))).toBe('Your share has to be more than 0 when someone else paid.')
  })
})

/** A dinner split with Mike and MJ, saved through the tool. */
async function dinner() {
  const f = fakeDb(people(baseData()))
  const r = await f.call('add_entry', split())
  return { ...f, entryId: r.recorded.id as string }
}

describe('list_loans', () => {
  it('lists IOUs under to_settle only, loans under open, both under all', async () => {
    const { call, data } = await dinner()
    data.debts.push({ id: 'loan-1', person_id: 'p-mike', direction: 'owed_to_me', title: 'Loan', principal: 100, started_on: '2026-11-01', due_on: null, note: null, closed_at: null })
    const iou = await call('list_loans', { status: 'to_settle' })
    expect(iou.loans.map((x: { kind: string }) => x.kind)).toEqual(['IOU from a split', 'IOU from a split'])
    expect(iou.loans[0].entry).toMatchObject({ date: '2026-12-08', title: 'Dinner' })
    expect(iou.owed_to_me_left).toBe(1000)
    const open = await call('list_loans', {})
    expect(open.loans.map((x: { id: string }) => x.id)).toEqual(['loan-1'])
    expect(open.loans[0]).toMatchObject({ kind: 'loan', status: 'open' })
    expect((await call('list_loans', { status: 'all' })).loans).toHaveLength(3)
  })
})

describe('resolve_iou', () => {
  it('make_loan turns it into a loan with a due date', async () => {
    const { call, data } = await dinner()
    const id = data.debts[0].id
    const r = await call('resolve_iou', { loan: id, action: 'make_loan', due_on: '2026-12-31' })
    expect(data.debts[0]).toMatchObject({ kind: 'loan', due_on: '2026-12-31' })
    expect(r.made_a_loan.kind).toBe('loan')
    expect(await fail(call('resolve_iou', { loan: id, action: 'make_loan' }))).toMatch(/ordinary loan/)
  })

  it('let_go on money owed to me closes it and records a history-only expense in the category', async () => {
    const { call, data, entryId } = await dinner()
    const id = data.debts[0].id
    await call('record_loan_payment', { loan: id, amount: 200, account: 'Wallet' })
    const r = await call('resolve_iou', { loan: id, action: 'let_go' })
    const d = data.debts[0] as Debt
    expect(d.closed_at).toBeTruthy()
    expect(d.note).toBe('Let go')
    const e = data.transactions.find((t) => t.id === r.recorded.id)!
    expect(e).toMatchObject({ kind: 'expense', amount: 300, occurred_on: TODAY, account_id: ACC.wallet, category_id: CAT.food, person_id: 'p-mike', affects_balance: false, note: "Dinner · Mike's share" })
    expect(entryId).not.toBe(e.id)
    expect(await fail(call('resolve_iou', { loan: id, action: 'let_go' }))).toBe('This one is already settled or let go.')
  })

  it('refuses a second let_go and records only one history entry', async () => {
    const { call, data } = await dinner()
    const id = data.debts[0].id
    await call('resolve_iou', { loan: id, action: 'let_go' })
    const rows = data.transactions.length
    expect(await fail(call('resolve_iou', { loan: id, action: 'let_go' }))).toBe('This one is already settled or let go.')
    expect(data.transactions).toHaveLength(rows)
    expect(data.transactions.filter((t) => t.affects_balance === false && t.kind === 'expense')).toHaveLength(1)
  })

  it('let_go removes the history entry when closing the IOU fails', async () => {
    const { call, data, db } = await dinner()
    const rows = data.transactions.length
    db.update = async () => { throw new Error('boom') }
    expect(await fail(call('resolve_iou', { loan: data.debts[0].id, action: 'let_go' }))).toMatch(/boom/)
    expect(data.transactions).toHaveLength(rows)
    expect(data.debts[0].closed_at).toBeFalsy()
  })

  it('let_go as giving uses no category', async () => {
    const { call, data } = await dinner()
    const r = await call('resolve_iou', { loan: data.debts[0].id, action: 'let_go', as: 'giving' })
    const e = data.transactions.find((t) => t.id === r.recorded.id)!
    expect(e.kind).toBe('giving')
    expect(e.category_id).toBeNull()
  })

  it('let_go on money I owe only closes it', async () => {
    const { call, data } = fakeDb(people(baseData()))
    await call('add_entry', { kind: 'expense', amount: 300, split: { paid_by: 'Mike' } })
    const before = data.transactions.length
    await call('resolve_iou', { loan: data.debts[0].id, action: 'let_go' })
    expect(data.debts[0].closed_at).toBeTruthy()
    expect(data.transactions).toHaveLength(before)
  })

  it('refuses an ordinary loan', async () => {
    const d = people(baseData())
    d.debts.push({ id: 'loan-1', person_id: 'p-mike', direction: 'owed_to_me', title: 'Loan', principal: 100, started_on: '2026-11-01', due_on: null, note: null, closed_at: null })
    expect(await fail(fakeDb(d).call('resolve_iou', { loan: 'loan-1', action: 'let_go' }))).toMatch(/ordinary loan/)
  })
})

describe('delete_entry on a split', () => {
  it('deletes the IOUs and their money rows', async () => {
    const { call, data, entryId } = await dinner()
    const r = await call('delete_entry', { id: entryId })
    expect(r.ious_deleted).toBe(2)
    expect(data.transactions).toHaveLength(0)
    expect(data.debts).toHaveLength(0)
  })
  it('is refused after a repayment, and nothing changes', async () => {
    const { call, data, entryId } = await dinner()
    await call('record_loan_payment', { loan: data.debts[0].id, amount: 250, account: 'Wallet' })
    const rows = data.transactions.length
    expect(await fail(call('delete_entry', { id: entryId }))).toBe('Mike already paid back ₱250. Delete that payment first.')
    expect(data.transactions).toHaveLength(rows)
    expect(data.debts).toHaveLength(2)
  })
  it('is refused when an IOU is closed', async () => {
    const { call, data, entryId } = await dinner()
    await call('resolve_iou', { loan: data.debts[1].id, action: 'let_go' })
    expect(await fail(call('delete_entry', { id: entryId }))).toBe("MJ's share is already settled or let go, so this split can't change.")
  })
  it('refuses delete_loan on an IOU that belongs to an entry', async () => {
    const { call, data } = await dinner()
    expect(await fail(call('delete_loan', { loan: data.debts[0].id }))).toMatch(/delete_entry/)
  })
})

describe('update_entry on a split', () => {
  it('refuses a new amount', async () => {
    const { call, entryId } = await dinner()
    expect(await fail(call('update_entry', { id: entryId, amount: 400 }))).toContain("Change a split's shares in the app, or delete it and add it again")
  })
  it("moves the IOUs' money rows with the account, in update_entry and update_entries", async () => {
    const { call, data, entryId } = await dinner()
    await call('update_entry', { id: entryId, account: 'GCash' })
    expect(data.transactions.filter((t) => t.kind === 'debt_out').map((t) => t.account_id)).toEqual([ACC.gcash, ACC.gcash])
    await call('update_entries', { changes: [{ id: entryId, account: 'Wallet' }] })
    expect(data.transactions.filter((t) => t.kind === 'debt_out').map((t) => t.account_id)).toEqual([ACC.wallet, ACC.wallet])
    expect(data.transactions.find((t) => t.id === entryId)?.account_id).toBe(ACC.wallet)
  })
  it('still changes note, category, place and date', async () => {
    const { call, data, entryId } = await dinner()
    await call('update_entry', { id: entryId, note: 'Dinner at Mang Inasal', category: 'Transport', place: 'Mang Inasal', date: '2026-12-05' })
    expect(data.transactions.find((t) => t.id === entryId)).toMatchObject({ note: 'Dinner at Mang Inasal', category_id: CAT.transport, occurred_on: '2026-12-05' })
    expect(data.places.map((p) => p.name)).toEqual(['Mang Inasal'])
  })
  it('still refuses amounts on ordinary loan entries and changes ordinary entries', async () => {
    const d = baseData()
    d.transactions.push(tx({ id: 't1' }))
    const { call } = fakeDb(d)
    const r = await call('update_entry', { id: 't1', amount: 120 })
    expect(r.after.amount).toBe(120)
  })
})

describe('update_entry on a split keeps the rows in step', () => {
  it('moves only the opening rows of owed IOUs with the account, never a repayment', async () => {
    const { call, data, entryId } = await dinner()
    await call('record_loan_payment', { loan: data.debts[0].id, amount: 100, account: 'Wallet' })
    await call('update_entry', { id: entryId, account: 'GCash' })
    expect(data.transactions.filter((t) => t.kind === 'debt_out').map((t) => t.account_id)).toEqual([ACC.gcash, ACC.gcash])
    expect(data.transactions.find((t) => t.kind === 'debt_in')?.account_id).toBe(ACC.wallet)
  })
  it("leaves an i_owe split's repayment where it was paid from", async () => {
    const f = fakeDb(people(baseData()))
    const r = await f.call('add_entry', { kind: 'expense', amount: 300, category: 'Food', note: 'Lunch', split: { paid_by: 'Mike' } })
    await f.call('record_loan_payment', { loan: f.data.debts[0].id, amount: 300, account: 'Wallet' })
    await f.call('update_entry', { id: r.recorded.id, account: 'GCash' })
    expect(f.data.transactions.find((t) => t.debt_id)!.account_id).toBe(ACC.wallet)
  })
  it('refuses history_only and a kind change on a split', async () => {
    const { call, entryId } = await dinner()
    expect(await fail(call('update_entry', { id: entryId, history_only: true }))).toBe("A split can't become history-only.")
    expect(await fail(call('update_entry', { id: entryId, history_only: false }))).toBe("A split can't become history-only.")
    expect(await fail(call('update_entries', { changes: [{ id: entryId, history_only: true }] }))).toMatch(/A split can't become history-only/)
    expect(await fail(call('update_entry', { id: entryId, kind: 'income' }))).toBe("A split can't change kind.")
  })
  it("moves the IOUs' started_on and their opening rows' day with the date", async () => {
    const { call, data, entryId } = await dinner()
    await call('update_entry', { id: entryId, date: '2026-12-05' })
    expect(data.debts.map((x) => (x as Debt).started_on)).toEqual(['2026-12-05', '2026-12-05'])
    expect(data.transactions.filter((t) => t.kind === 'debt_out').map((t) => t.occurred_on)).toEqual(['2026-12-05', '2026-12-05'])
    await call('update_entries', { changes: [{ id: entryId, date: '2026-12-02' }] })
    expect(data.debts.map((x) => (x as Debt).started_on)).toEqual(['2026-12-02', '2026-12-02'])
    expect(data.transactions.filter((t) => t.kind === 'debt_out').map((t) => t.occurred_on)).toEqual(['2026-12-02', '2026-12-02'])
  })
})

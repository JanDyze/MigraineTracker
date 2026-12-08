// Claude's tool call is checked before it reaches the app: ids must be the person's own, amounts positive,
// dates real, and everything bounded. Anything doubtful is dropped (the app then asks for it).
import { FREQUENCIES, KINDS, MISSING, type Context, type EntryOut, type PhotoUse } from './prompt.ts'

const DATE = /^\d{4}-\d{2}-\d{2}$/
const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined)
const money = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v * 100) / 100 : null)

const CHOICE_ALIASES: Record<string, string> = { account: 'account_id', to_account: 'to_account_id', category: 'category_id', date: 'occurred_on' }
const canonChoice = (v: string | undefined) => {
  const m = v?.match(/^([a-z_]+):(.*)$/s)
  return m && CHOICE_ALIASES[m[1]] ? `${CHOICE_ALIASES[m[1]]}:${m[2]}` : v
}

/** KATY speaks as KATY: a slip like "Ate KATY" becomes "KATY". Only that exact pairing, never the word "ate" alone
 * (it's also English: "you ate at Jollibee", and it's right for someone else, like "Ate Joy"). */
export function ownVoice(s: string): string {
  return s.replace(/\b(?:ate|Ate|ATE)\s+(KATY|Katy|katy)\b/g, 'KATY')
}

export function cleanEntries(raw: unknown, c: Context, photoCount: number): EntryOut[] {
  const acc = new Set(c.accounts.map((a) => a.id))
  const cat = new Map(c.categories.map((x) => [x.id, x.kind]))
  const bills = new Set(c.bills.map((b) => b.id))
  const goals = new Set((c.goals ?? []).map((g) => g.id))
  const loans = new Set((c.loans ?? []).map((l) => l.id))
  const out: EntryOut[] = []
  for (const e of (Array.isArray(raw) ? raw : []).slice(0, 20) as Record<string, unknown>[]) {
    const kind = e.kind as EntryOut['kind']
    if (!KINDS.includes(kind)) continue
    const catKind = kind === 'income' || kind === 'giving' ? kind : 'expense'
    // a bill can be income too; a budget is for spending
    const okCat = (id: unknown) => typeof id === 'string' && (kind === 'bill_new' ? cat.has(id) : cat.get(id) === catKind)
    // a chip that names an id must name one of theirs
    const okChoice = (v: string) => {
      const m = v.match(/^(account_id|to_account_id|category_id|goal_id|debt_id):(.*)$/s)
      if (!m) return true
      if (m[1] === 'category_id') return cat.has(m[2])
      if (m[1] === 'goal_id') return goals.has(m[2])
      if (m[1] === 'debt_id') return loans.has(m[2])
      return acc.has(m[2])
    }
    // an item can be named without a price (or with an unusable one): it stays, priced null
    const items = (Array.isArray(e.items) ? e.items : [])
      .slice(0, 40)
      .map((i: Record<string, unknown>) => ({
        name: str(i.name, 80),
        amount: money(i.amount),
        ...(Number.isInteger(i.qty) && (i.qty as number) >= 1 && (i.qty as number) <= 999 && { qty: i.qty as number }),
        category_id: okCat(i.category_id) ? (i.category_id as string) : null,
      }))
      .filter((i): i is { name: string; amount: number | null; qty?: number; category_id: string | null } => !!i.name)
    const entry: EntryOut = {
      ref: str(e.ref, 40) ?? crypto.randomUUID().slice(0, 8),
      status: e.status === 'ready' ? 'ready' : 'needs',
      kind,
      amount: money(e.amount),
      ...(acc.has(e.account_id as string) && { account_id: e.account_id as string }),
      ...((kind === 'transfer' || kind === 'goal_add') && acc.has(e.to_account_id as string) && { to_account_id: e.to_account_id as string }),
      ...(e.account_assumed === true && { account_assumed: true }),
      ...(okCat(e.category_id) && { category_id: e.category_id as string }),
      ...(str(e.place, 80) && { place: str(e.place, 80) }),
      ...(str(e.person, 60) && { person: str(e.person, 60) }),
      ...(Array.isArray(e.with_people) && {
        with_people: [...new Set((e.with_people as unknown[]).map((x) => str(x, 60)).filter((x): x is string => !!x && x !== str(e.person, 60)))].slice(0, 10),
      }),
      ...(items.length && { items }),
      ...(str(e.note, 500) && { note: str(e.note, 500) }),
      ...(kind !== 'note' && str(e.details, 2000) && { details: str(e.details, 2000) }),
      ...(typeof e.occurred_on === 'string' && DATE.test(e.occurred_on) && { occurred_on: e.occurred_on }),
      ...(typeof e.remind_on === 'string' && DATE.test(e.remind_on) && { remind_on: e.remind_on }),
      ...((kind === 'bill_paid' || kind === 'bill_skip') && bills.has(e.bill_id as string) && { bill_id: e.bill_id as string }),
      ...(kind === 'goal_add' && goals.has(e.goal_id as string) && { goal_id: e.goal_id as string }),
      ...(kind === 'goal_new' && typeof e.target_on === 'string' && DATE.test(e.target_on) && { target_on: e.target_on }),
      ...(kind === 'loan_paid' && loans.has(e.debt_id as string) && { debt_id: e.debt_id as string }),
      ...(kind === 'bill_new' && FREQUENCIES.includes(e.frequency as (typeof FREQUENCIES)[number]) && { frequency: e.frequency as (typeof FREQUENCIES)[number] }),
      ...(kind === 'bill_new' && typeof e.next_due === 'string' && DATE.test(e.next_due) && { next_due: e.next_due }),
      ...(Array.isArray(e.photo_indexes) && {
        photo_indexes: (e.photo_indexes as unknown[]).filter((i): i is number => Number.isInteger(i) && (i as number) >= 0 && (i as number) < photoCount),
      }),
      ...(MISSING.includes(e.missing as EntryOut['missing'] & string) && { missing: e.missing as EntryOut['missing'] }),
      ...(str(e.question, 200) && { question: str(e.question, 200) }),
      ...(Array.isArray(e.choices) && {
        choices: (e.choices as Record<string, unknown>[])
          .map((x) => ({ label: str(x?.label, 40), value: canonChoice(str(x?.value, 120)) }))
          .filter((x): x is { label: string; value: string } => !!x.label && !!x.value && okChoice(x.value))
          .slice(0, 6),
      }),
    }
    // a "ready" entry must really be saveable: downgrade it when something essential is missing
    const need = (m: NonNullable<EntryOut['missing']>) => {
      entry.status = 'needs'
      entry.missing ??= m
    }
    if (kind === 'transfer') {
      if (e.account_assumed === true) {
        delete entry.account_assumed
        delete entry.account_id
      }
      if (entry.to_account_id && entry.to_account_id === entry.account_id) delete entry.to_account_id
    }
    if (kind !== 'note' && kind !== 'bill_skip' && entry.amount == null) need('amount')
    if (kind === 'transfer') {
      if (!entry.account_id) need('account')
      if (!entry.to_account_id) need('to_account')
    }
    if ((kind === 'bill_paid' || kind === 'bill_skip') && !entry.bill_id) need('what')
    if ((kind === 'lend' || kind === 'borrow') && !entry.person) need('what')
    if (entry.status === 'needs' && !entry.missing && entry.amount == null && kind !== 'note' && kind !== 'bill_skip') entry.missing = 'amount'
    // a question with nothing named as missing: keep it a question, so the app doesn't save over it
    if (entry.status === 'needs' && !entry.missing && (entry.amount != null || kind === 'bill_skip')) entry.missing = 'what'
    out.push(entry)
  }
  return out
}

export function cleanPhotos(raw: unknown, photoCount: number): PhotoUse[] {
  const uses = ['receipt', 'item', 'place', 'person', 'other']
  return (Array.isArray(raw) ? raw : [])
    .filter((p: Record<string, unknown>) => Number.isInteger(p?.index) && (p.index as number) >= 0 && (p.index as number) < photoCount && uses.includes(p.use as string))
    .map((p: Record<string, unknown>) => ({ index: p.index as number, use: p.use as PhotoUse['use'], ...(str(p.name, 80) && { name: str(p.name, 80) }) }))
}

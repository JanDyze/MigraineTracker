// What KATY says when she reaches someone outside the app: the evening summary (day, week or month) and alerts.
// Pure functions of one person's Manna and the clock, so they can be tried without a database or a phone.
// The figures come from manna-mcp/money.ts (a port of the app's own maths), so they match what the app shows.
import {
  type Data, type Recurring, type Tx,
  addDays, balances, cardStatus, daysBetween, debtLeft, endOfMonth, monthOf, monthPlan, monthTotals, round2, tithe,
} from '../manna-mcp/money.ts'

export type Prefs = {
  digest: boolean
  digest_hour: number
  weekly_day: number
  alerts: boolean
  alert_bills: boolean
  alert_budgets: boolean
  alert_loans: boolean
  alert_cards: boolean
  email_digest: boolean
  email_alerts: boolean
}

export const DEFAULT_PREFS: Prefs = {
  digest: true, digest_hour: 21, weekly_day: 0,
  alerts: true, alert_bills: true, alert_budgets: true, alert_loans: true, alert_cards: true,
  email_digest: false, email_alerts: false,
}

/** Alerts only go out in waking hours: from 8 am until the 10 pm tick. */
export const ALERT_HOURS = { from: 8, to: 21 }

export type Clock = { today: string; hour: number; weekday: number }

/** The calendar day, hour and weekday (0 = Sunday) where the person lives. */
export function clockIn(tz: string, now = new Date()): Clock {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short' })
      .formatToParts(now).map((p) => [p.type, p.value]),
  )
  return {
    today: `${parts.year}-${parts.month}-${parts.day}`,
    hour: Number(parts.hour) % 24,
    weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday),
  }
}

/** One notification. `key` says what it is, so it's sent once; `url` is where tapping it opens the app. */
export type Message = { key: string; title: string; body: string; url: string; tag: string }

/** The evening summary, with the facts behind it for a longer email. */
export type Digest = Message & {
  kind: 'day' | 'week' | 'month'
  facts: { label: string; value: string }[]
  top: { name: string; amount: number }[]
  upcoming: { title: string; amount: number; when: string }[]
}

// ---------------------------------------------------------------- words

const fmt0 = new Intl.NumberFormat('en-PH', { maximumFractionDigits: 0 })
const fmt2 = new Intl.NumberFormat('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

/** ₱1,250 or ₱1,250.50, the same as the app's peso(). */
export function peso(n: number): string {
  const abs = Math.abs(n)
  return `${n < 0 ? '−' : ''}₱${(Math.round(abs * 100) % 100 !== 0 ? fmt2 : fmt0).format(abs)}`
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const monthName = (month: string) => MONTHS[Number(month.slice(5, 7)) - 1]
const weekdayOf = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay()

/** "Food ₱600", "Food ₱600 and Transport ₱300", "Food ₱600, Transport ₱300 and Load ₱100" */
function andList(items: string[]): string {
  return items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`
}

// ---------------------------------------------------------------- the money behind the words

const isOut = (r: Recurring) => r.kind !== 'income'

/** Bills (not income) still to pay between two days, inclusive. */
function billsBetween(d: Data, from: string, to: string): Recurring[] {
  return d.recurring.filter((r) => r.active && isOut(r) && r.next_due >= from && r.next_due <= to)
    .sort((a, b) => a.next_due.localeCompare(b.next_due) || b.amount - a.amount)
}

/** Spending between two days, inclusive, with its biggest categories. */
function spending(d: Data, from: string, to: string) {
  const inRange = (t: Tx) => t.occurred_on >= from && t.occurred_on <= to
  const txs = d.transactions.filter(inRange)
  const byCat = new Map<string, number>()
  let spent = 0
  let given = 0
  let income = 0
  for (const t of txs) {
    // balance fixes from a month-end check aren't spending or income
    if (t.is_adjustment) continue
    if (t.kind === 'expense') {
      spent += t.amount
      const name = d.categories.find((c) => c.id === t.category_id)?.name ?? 'Other'
      byCat.set(name, (byCat.get(name) ?? 0) + t.amount)
    } else if (t.kind === 'giving') given += t.amount
    else if (t.kind === 'income') income += t.amount
  }
  const top = [...byCat].map(([name, amount]) => ({ name, amount: round2(amount) })).sort((a, b) => b.amount - a.amount)
  return { count: txs.length, spent: round2(spent), given: round2(given), income: round2(income), top }
}

/** Whether there's anything to talk about yet: someone who hasn't set up or logged anything gets no summary. */
export function inUse(d: Data): boolean {
  return Boolean(d.settings.onboarded_at) || d.transactions.length > 0
}

// ---------------------------------------------------------------- the evening summary

/**
 * Tonight's summary, if it's time: the month's on its last day, the week's on their chosen weekday, otherwise the
 * day's. Null before their hour. `force` gives today's day summary at any hour (for "Send a test").
 */
export function digestFor(d: Data, p: Prefs, c: Clock, force?: 'day' | 'week' | 'month'): Digest | null {
  if (!force && c.hour < p.digest_hour) return null
  const month = monthOf(c.today)
  const kind = force ?? (c.today === endOfMonth(month) ? 'month' : c.weekday === p.weekly_day ? 'week' : 'day')
  const plan = monthPlan(d.budgets, monthTotals(d.transactions, month), c.today, month)
  const hasPlan = plan.budget_total > 0
  // the evening: today's spending is in, so what's left is for the days after today
  const daysAhead = Math.max(0, plan.days_left - 1)
  const planLine = !hasPlan
    ? null
    : plan.left < 0
      ? `${peso(-plan.left)} over ${monthName(month)}’s plan.`
      : daysAhead > 0
        ? `${peso(plan.left)} left for ${monthName(month)}, about ${peso(Math.floor(plan.left / daysAhead))} a day.`
        : `${peso(plan.left)} of ${monthName(month)}’s plan unspent.`
  const key = `digest:${c.today}`

  if (kind === 'day') {
    const day = spending(d, c.today, c.today)
    const tomorrow = billsBetween(d, addDays(c.today, 1), addDays(c.today, 1))
    const title = day.count === 0 ? 'Nothing logged today' : day.spent > 0 ? `Today: ${peso(day.spent)} spent` : 'Today: nothing spent'
    const parts: string[] = []
    if (day.count === 0) parts.push('Anything to write down before you rest?')
    else if (day.top.length > 1) parts.push(`Most on ${day.top[0].name} (${peso(day.top[0].amount)}).`)
    if (planLine) parts.push(planLine)
    if (tomorrow.length) parts.push(`Tomorrow: ${andList(tomorrow.slice(0, 3).map((b) => `${b.title} ${peso(b.amount)}`))}.`)
    return {
      kind, key, title, body: parts.join(' '), url: day.count === 0 ? '/add' : '/activity', tag: 'digest',
      facts: [
        { label: 'Spent today', value: peso(day.spent) },
        ...(day.given ? [{ label: 'Given', value: peso(day.given) }] : []),
        ...(day.income ? [{ label: 'Received', value: peso(day.income) }] : []),
        ...(hasPlan ? [{ label: `Left for ${monthName(month)}`, value: peso(plan.left) }] : []),
      ],
      top: day.top.slice(0, 5),
      upcoming: tomorrow.map((b) => ({ title: b.title, amount: b.amount, when: 'tomorrow' })),
    }
  }

  if (kind === 'week') {
    const from = addDays(c.today, -6)
    const week = spending(d, from, c.today)
    const ahead = billsBetween(d, addDays(c.today, 1), addDays(c.today, 7))
    const parts: string[] = []
    if (week.top.length) parts.push(`Most on ${andList(week.top.slice(0, 2).map((t) => `${t.name} ${peso(t.amount)}`))}.`)
    const moved = [week.given ? `gave ${peso(week.given)}` : '', week.income ? `received ${peso(week.income)}` : ''].filter(Boolean)
    if (moved.length) parts.push(`You ${moved.join(' and ')}.`)
    if (planLine) parts.push(planLine)
    if (ahead.length) parts.push(`This week: ${andList(ahead.slice(0, 3).map((b) => `${b.title} (${DAYS[weekdayOf(b.next_due)].slice(0, 3)})`))}.`)
    if (!week.count) parts.unshift('A quiet week in the journal. Anything to catch up on?')
    return {
      kind, key, title: `Your week: ${peso(week.spent)} spent`, body: parts.join(' '), url: '/activity', tag: 'digest',
      facts: [
        { label: 'Spent this week', value: peso(week.spent) },
        { label: 'Given', value: peso(week.given) },
        { label: 'Received', value: peso(week.income) },
        ...(hasPlan ? [{ label: `Left for ${monthName(month)}`, value: peso(plan.left) }] : []),
      ],
      top: week.top.slice(0, 6),
      upcoming: ahead.map((b) => ({ title: b.title, amount: b.amount, when: `${DAYS[weekdayOf(b.next_due)]} ${Number(b.next_due.slice(8))}` })),
    }
  }

  // the month, on its last evening
  const m = spending(d, `${month}-01`, c.today)
  const t = tithe(d.transactions, d.categories, month, d.settings)
  const name = monthName(month)
  const parts: string[] = []
  if (m.top.length) parts.push(`Most on ${andList(m.top.slice(0, 2).map((x) => `${x.name} ${peso(x.amount)}`))}.`)
  if (hasPlan) parts.push(plan.left >= 0 ? `${peso(plan.left)} of the plan unspent.` : `${peso(-plan.left)} over the plan.`)
  if (t.due > 0) parts.push(t.done ? 'Tithe given in full.' : `${peso(t.left)} of the tithe still to give.`)
  parts.push('Count your accounts when you’re ready to close the month.')
  const nextMonth = addDays(c.today, 1)
  return {
    kind, key,
    title: hasPlan ? `${name}: ${peso(m.spent)} of ${peso(plan.budget_total)} spent` : `${name}: ${peso(m.spent)} spent`,
    body: parts.join(' '), url: '/check', tag: 'digest',
    facts: [
      { label: `Spent in ${name}`, value: peso(m.spent) },
      ...(hasPlan ? [{ label: 'Plan', value: peso(plan.budget_total) }] : []),
      { label: 'Received', value: peso(m.income) },
      { label: 'Given', value: peso(m.given) },
      ...(t.due > 0 ? [{ label: `Tithe (${'percent' in t ? `${t.percent}%` : 'set amount'})`, value: t.done ? 'given' : `${peso(t.left)} to go` }] : []),
    ],
    top: m.top.slice(0, 8),
    upcoming: billsBetween(d, nextMonth, addDays(nextMonth, 6)).map((b) => ({ title: b.title, amount: b.amount, when: `${DAYS[weekdayOf(b.next_due)]} ${Number(b.next_due.slice(8))}` })),
  }
}

// ---------------------------------------------------------------- alerts

/**
 * Everything that needs the person now, by the kinds they asked for. Each has a key that names its moment
 * ("due tomorrow", "over budget in November"), so the caller sends it once and drops the ones already sent.
 * Nothing in quiet hours.
 */
export function alertsFor(d: Data, p: Prefs, c: Clock): Message[] {
  if (c.hour < ALERT_HOURS.from || c.hour > ALERT_HOURS.to) return []
  const out: Message[] = []
  const month = monthOf(c.today)
  const accountName = (id: string | null) => d.accounts.find((a) => a.id === id)?.name ?? null

  if (p.alert_bills) {
    for (const b of d.recurring) {
      if (!b.active || !isOut(b)) continue
      const n = daysBetween(c.today, b.next_due)
      const stage = n === 1 ? 'tomorrow' : n === 0 ? 'today' : n < 0 ? 'late' : null
      if (!stage) continue
      const to = b.kind === 'transfer' ? accountName(b.to_account_id ?? null) : null
      const from = accountName(b.account_id)
      out.push({
        key: `bill:${b.id}:${b.next_due}:${stage}`,
        tag: `bill-${b.id}`,
        url: '/plan/bills',
        title: stage === 'late' ? `${b.title} is ${-n === 1 ? 'a day' : `${-n} days`} late` : `${b.title} is due ${stage}`,
        body: `${peso(b.amount)}${from ? ` from ${from}` : ''}${to ? ` to ${to}` : ''}. Mark it paid in Bills once it’s done.`,
      })
    }
  }

  if (p.alert_budgets) {
    const totals = monthTotals(d.transactions, month)
    const plan = monthPlan(d.budgets, totals, c.today, month)
    const days = plan.days_left
    for (const b of d.budgets) {
      if (b.amount <= 0) continue
      const cat = d.categories.find((x) => x.id === b.category_id)
      if (!cat) continue
      const spent = round2(totals.byCategory.get(b.category_id) ?? 0)
      const used = spent / b.amount
      const base = `budget:${b.category_id}:${month}`
      if (used > 1) {
        out.push({
          key: `${base}:100`, tag: `budget-${b.category_id}`, url: '/plan/budgets',
          title: `${cat.name} is over budget`,
          body: `${peso(spent)} spent of ${peso(b.amount)} for ${monthName(month)}, ${peso(round2(spent - b.amount))} over.`,
        })
      } else if (used >= 0.8) {
        const left = round2(b.amount - spent)
        out.push({
          key: `${base}:80`, tag: `budget-${b.category_id}`, url: '/plan/budgets',
          title: `${cat.name}: ${peso(left)} left`,
          body: `${Math.round(used * 100)}% of ${peso(b.amount)} used, with ${days} day${days === 1 ? '' : 's'} to go${left > 0 && days > 0 ? `: about ${peso(Math.floor(left / days))} a day` : ''}.`,
        })
      }
    }
    if (plan.budget_total > 0 && plan.left < 0) {
      out.push({
        key: `plan:${month}:100`, tag: 'plan', url: '/plan/budgets',
        title: `Over ${monthName(month)}’s plan`,
        body: `${peso(plan.spent)} spent of ${peso(plan.budget_total)}, ${peso(-plan.left)} over, with ${days} day${days === 1 ? '' : 's'} left.`,
      })
    }
  }

  if (p.alert_loans) {
    const tomorrow = addDays(c.today, 1)
    for (const debt of d.debts) {
      if (debt.closed_at || !debt.due_on) continue
      const left = debtLeft(debt, d.transactions)
      if (left <= 0) continue
      const who = d.people.find((x) => x.id === debt.person_id)?.name ?? 'Someone'
      const mine = debt.direction === 'i_owe'
      // what you owe: a day's notice and the day itself; what you're owed: the day itself
      const stage = debt.due_on === c.today ? 'today' : mine && debt.due_on === tomorrow ? 'tomorrow' : null
      if (!stage) continue
      out.push({
        key: `loan:${debt.id}:${debt.due_on}:${stage}`, tag: `loan-${debt.id}`, url: `/owed/${debt.id}`,
        title: mine ? `${peso(left)} to ${who}, due ${stage}` : `${who}’s ${peso(left)} is due back today`,
        body: mine
          ? `For “${debt.title}”. Record it in Owed once it’s paid.`
          : `For “${debt.title}”. A gentle word may help; record it in Owed when it comes in.`,
      })
    }
    for (const n of d.notes) {
      if (n.done_at || n.remind_on !== c.today) continue
      out.push({
        key: `note:${n.id}:${n.remind_on}`, tag: `note-${n.id}`, url: '/notes',
        title: n.person ? `KATY remembers: ${n.person}` : 'KATY remembers',
        body: `${n.body.length > 160 ? `${n.body.slice(0, 157)}…` : n.body}${n.amount ? ` (${peso(n.amount)})` : ''}`,
      })
    }
  }

  if (p.alert_cards) {
    const bal = balances(d.accounts, d.transactions)
    for (const a of d.accounts) {
      if (a.kind !== 'card' || a.archived || !a.credit_limit) continue
      const s = cardStatus(a, bal.get(a.id) ?? 0)
      if (s.left == null || s.left > a.credit_limit * 0.1) continue
      out.push({
        key: `card:${a.id}:${month}:90`, tag: `card-${a.id}`, url: '/settings',
        title: s.left <= 0 ? `${a.name} is at its limit` : `${a.name}: only ${peso(s.left)} left`,
        body: `${peso(s.owed)} owed of a ${peso(a.credit_limit)} limit.`,
      })
    }
  }

  return out
}

/** Several alerts at once become one notification (each still logged on its own). */
export function bundle(list: Message[]): Message {
  if (list.length === 1) return list[0]
  return {
    key: list.map((m) => m.key).join('|'),
    tag: 'alerts',
    url: '/',
    title: `${list.length} things need you`,
    body: list.map((m) => m.title).join(' · '),
  }
}

// ---------------------------------------------------------------- email

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!)

export type Email = { subject: string; html: string; text: string }

/** A plain, warm page in Manna's colours. `app` is the app's address, for the button and links. */
function page(heading: string, intro: string, inner: string, app: string, button: { label: string; url: string }): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(heading)}</title></head>
<body style="margin:0;background:#fbf7ef;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1e2b45">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#fbf7ef"><tr><td align="center" style="padding:28px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px">
<tr><td style="font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#a77a2c;font-weight:600;padding-bottom:6px">Manna</td></tr>
<tr><td style="font-size:24px;font-weight:700;line-height:1.25;padding-bottom:10px">${esc(heading)}</td></tr>
<tr><td style="font-size:15px;line-height:1.55;color:#4a5468;padding-bottom:20px">${esc(intro)}</td></tr>
<tr><td style="background:#ffffff;border-radius:16px;padding:6px 18px;border:1px solid #ece4d3">${inner}</td></tr>
${app ? `<tr><td style="padding:22px 0 0"><a href="${esc(app + button.url)}" style="display:inline-block;background:#1e2b45;color:#ffffff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:12px">${esc(button.label)}</a></td></tr>` : ''}
<tr><td style="height:22px"></td></tr>
<tr><td style="font-size:12px;line-height:1.5;color:#8a8f9c">From KATY, your Manna. Change what she sends in Manna → Settings → Reminders.</td></tr>
</table></td></tr></table></body></html>`
}

const row = (label: string, value: string, strong = false) =>
  `<tr><td style="padding:10px 0;border-bottom:1px solid #f1ebdd;font-size:15px">${esc(label)}</td><td align="right" style="padding:10px 0;border-bottom:1px solid #f1ebdd;font-size:15px;${strong ? 'font-weight:700' : ''}">${esc(value)}</td></tr>`
const table = (rows: string) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows}</table>`
const sub = (title: string) => `<p style="margin:16px 0 4px;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:#a77a2c;font-weight:600">${esc(title)}</p>`

export function digestEmail(g: Digest, app: string): Email {
  let inner = table(g.facts.map((f, i) => row(f.label, f.value, i === 0)).join(''))
  if (g.top.length) inner += sub('Where it went') + table(g.top.map((t) => row(t.name, peso(t.amount))).join(''))
  if (g.upcoming.length) inner += sub(g.kind === 'day' ? 'Tomorrow' : 'Coming up') + table(g.upcoming.map((u) => row(`${u.title} · ${u.when}`, peso(u.amount))).join(''))
  const button = g.kind === 'month' ? { label: 'Close the month', url: '/check' } : { label: 'Open Manna', url: g.url }
  const text = [g.title, '', g.body, '', ...g.facts.map((f) => `${f.label}: ${f.value}`),
    ...(g.top.length ? ['', 'Where it went:', ...g.top.map((t) => `  ${t.name}: ${peso(t.amount)}`)] : []),
    ...(g.upcoming.length ? ['', 'Coming up:', ...g.upcoming.map((u) => `  ${u.title} (${u.when}): ${peso(u.amount)}`)] : []),
    ...(app ? ['', app + button.url] : [])].join('\n')
  return { subject: g.title, html: page(g.title, g.body, inner, app, button), text }
}

export function alertsEmail(list: Message[], app: string): Email {
  const one = list.length === 1
  const subject = one ? list[0].title : `${list.length} things need you`
  const inner = list.map((m, i) =>
    `<div style="padding:12px 0;${i < list.length - 1 ? 'border-bottom:1px solid #f1ebdd' : ''}"><p style="margin:0 0 4px;font-weight:600;font-size:15px">${esc(m.title)}</p><p style="margin:0;font-size:14px;line-height:1.5;color:#4a5468">${esc(m.body)}</p></div>`).join('')
  const text = list.map((m) => `${m.title}\n${m.body}`).join('\n\n') + (app ? `\n\n${app}${one ? list[0].url : '/'}` : '')
  return { subject, html: page(subject, one ? 'KATY wanted you to know.' : 'A few things KATY wanted you to know.', inner, app, { label: 'Open Manna', url: one ? list[0].url : '/' }), text }
}

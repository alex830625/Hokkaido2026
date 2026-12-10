// Pure helpers for the shared (Firebase) ledger. No Firebase imports here so
// this file can be unit-tested in Node and imported by firebase-ledger.js.

export function hashId(prefix, text) {
  // FNV-1a 32-bit, run twice with different seeds for a longer id.
  const s = String(text ?? '');
  const run = (seed) => {
    let h = seed >>> 0;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(36);
  };
  return `${prefix}_${run(0x811c9dc5)}${run(0x9e3779b1)}`;
}

export function personIdForName(name) {
  return hashId('p', String(name ?? '').trim().toLowerCase());
}

export function amountTwd(amount, currency, rate, fallbackRate) {
  const r = Number(rate) > 0 ? Number(rate) : Number(fallbackRate) || 0;
  return currency === 'JPY' ? Number(amount || 0) * r : Number(amount || 0);
}

// Balances in TWD. Each expense uses its own rate snapshot when present.
export function calcBalances(peopleCount, expenses, fallbackRate) {
  const bals = Array.from({ length: peopleCount }, () => 0);
  for (const e of expenses || []) {
    if (e.settled) continue;
    const total = amountTwd(e.amount, e.currency, e.rate, fallbackRate);
    if (bals[e.payer] !== undefined) bals[e.payer] += total;
    for (const sh of e.shares || []) {
      if (bals[sh.person] !== undefined) {
        bals[sh.person] -= amountTwd(sh.amount, e.currency, e.rate, fallbackRate);
      }
    }
  }
  return bals;
}

// Content fingerprint used to dedupe a local import against cloud expenses,
// independent of document ids and person ids (names are used instead).
export function expenseFingerprint({ date, title, amount, currency, payerName, shares, settled }) {
  const normShares = (shares || [])
    .map((s) => `${String(s.name ?? '').trim().toLowerCase()}:${Number(s.amount || 0).toFixed(2)}`)
    .sort()
    .join(',');
  return [
    date || '',
    String(title ?? '').trim().toLowerCase(),
    Number(amount || 0).toFixed(2),
    currency || '',
    String(payerName ?? '').trim().toLowerCase(),
    normShares,
    settled ? '1' : '0',
  ].join('|');
}

export function historyFingerprint({ at, title, transfers }) {
  const norm = (transfers || [])
    .map((t) => `${String(t.fromName ?? '').trim().toLowerCase()}>${String(t.toName ?? '').trim().toLowerCase()}:${Number(t.twd || 0).toFixed(2)}`)
    .sort()
    .join(',');
  return [at || '', String(title ?? '').trim().toLowerCase(), norm].join('|');
}

const tsMillis = (v) => {
  if (!v) return 0;
  if (typeof v.toMillis === 'function') return v.toMillis();
  if (typeof v.seconds === 'number') return v.seconds * 1000;
  const n = Date.parse(v);
  return Number.isFinite(n) ? n : 0;
};

// Convert Firestore documents into the index-based model the existing UI uses.
// peopleDocs/expenseDocs/historyDocs: arrays of {id, ...data}.
export function cloudToLocal(peopleDocs, expenseDocs, historyDocs) {
  const people = [...(peopleDocs || [])].sort(
    (a, b) => (a.order ?? 0) - (b.order ?? 0) || tsMillis(a.createdAt) - tsMillis(b.createdAt) || a.id.localeCompare(b.id),
  );
  const indexById = new Map(people.map((p, i) => [p.id, i]));
  const expenses = [...(expenseDocs || [])]
    .sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')) || tsMillis(a.createdAt) - tsMillis(b.createdAt) || a.id.localeCompare(b.id))
    .map((e) => ({
      id: e.id,
      date: e.date || '',
      title: e.title || '',
      amount: Number(e.amount || 0),
      currency: e.currency || 'JPY',
      payer: indexById.get(e.payerId) ?? 0,
      method: e.method || '其他',
      participants: (e.participantIds || []).map((id) => indexById.get(id)).filter((i) => i !== undefined),
      splitMode: e.splitMode || 'equal',
      shares: (e.shares || [])
        .map((s) => ({ person: indexById.get(s.personId), amount: Number(s.amount || 0) }))
        .filter((s) => s.person !== undefined),
      memo: e.memo || '',
      settled: !!e.settled,
      rate: Number(e.rate) > 0 ? Number(e.rate) : null,
    }));
  const history = [...(historyDocs || [])]
    .sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')) || a.id.localeCompare(b.id))
    .map((h) => ({
      id: h.id,
      at: h.at || '',
      title: h.title || '',
      transfers: (h.transfers || [])
        .map((t) => ({
          from: indexById.get(t.fromId),
          to: indexById.get(t.toId),
          twd: Number(t.twd || 0),
          jpy: Number(t.jpy || 0),
        }))
        .filter((t) => t.from !== undefined && t.to !== undefined),
    }));
  return {
    people: people.map((p) => p.name || ''),
    peopleIds: people.map((p) => p.id),
    expenses,
    history,
  };
}

// Comparable (timestamp/identity-free) form of a cloud expense document,
// used to decide whether a local edit actually changed anything.
export function comparableExpense(doc) {
  return JSON.stringify({
    date: doc.date || '',
    title: doc.title || '',
    amount: Number(doc.amount || 0),
    currency: doc.currency || '',
    payerId: doc.payerId || '',
    method: doc.method || '',
    participantIds: [...(doc.participantIds || [])],
    splitMode: doc.splitMode || '',
    shares: (doc.shares || []).map((s) => ({ personId: s.personId, amount: Number(s.amount || 0) })),
    memo: doc.memo || '',
    settled: !!doc.settled,
    rate: Number(doc.rate) > 0 ? Number(doc.rate) : null,
  });
}

export function comparableHistory(doc) {
  return JSON.stringify({
    at: doc.at || '',
    title: doc.title || '',
    transfers: (doc.transfers || []).map((t) => ({
      fromId: t.fromId,
      toId: t.toId,
      twd: Number(t.twd || 0),
      jpy: Number(t.jpy || 0),
    })),
  });
}

// Build the cloud document body (without timestamps/identity) for a local expense.
export function localExpenseToCloud(e, peopleIds, fallbackRate) {
  return {
    date: e.date || '',
    title: String(e.title || '').slice(0, 60),
    amount: Number(e.amount || 0),
    currency: e.currency === 'TWD' ? 'TWD' : 'JPY',
    payerId: peopleIds[e.payer] || '',
    method: String(e.method || '其他').slice(0, 20),
    participantIds: (e.participants || []).map((i) => peopleIds[i]).filter(Boolean),
    splitMode: e.splitMode === 'custom' ? 'custom' : 'equal',
    shares: (e.shares || [])
      .map((s) => ({ personId: peopleIds[s.person] || '', amount: Number(s.amount || 0) }))
      .filter((s) => s.personId),
    memo: String(e.memo || '').slice(0, 100),
    settled: !!e.settled,
    rate: Number(e.rate) > 0 ? Number(e.rate) : Number(fallbackRate) || 0.218,
  };
}

export function localHistoryToCloud(h, peopleIds) {
  return {
    at: h.at || '',
    title: String(h.title || '').slice(0, 80),
    transfers: (h.transfers || [])
      .map((t) => ({
        fromId: peopleIds[t.from] || '',
        toId: peopleIds[t.to] || '',
        twd: Number(t.twd || 0),
        jpy: Number(t.jpy || 0),
      }))
      .filter((t) => t.fromId && t.toId),
  };
}

// Plan the per-document writes needed to bring the cloud in line with the
// local model. lastDocs: {people:Map, expenses:Map, history:Map} of id->doc.
// current: {people:[names], peopleIds:[ids], expenses:[local], history:[local]}
// Returns upserts (id + body) and deletes (ids) per collection. People with a
// missing id get a deterministic id derived from their name.
export function planSync(lastDocs, current, fallbackRate) {
  const peopleIds = current.people.map((name, i) => current.peopleIds?.[i] || personIdForName(name));
  const plan = {
    peopleIds,
    peopleUpserts: [],
    peopleDeletes: [],
    expenseUpserts: [],
    expenseDeletes: [],
    historyUpserts: [],
    historyDeletes: [],
  };
  const seenPeople = new Set();
  current.people.forEach((name, i) => {
    const id = peopleIds[i];
    seenPeople.add(id);
    const prev = lastDocs.people.get(id);
    if (!prev || prev.name !== name || prev.order !== i) {
      plan.peopleUpserts.push({ id, body: { name: String(name).slice(0, 20), order: i } });
    }
  });
  for (const id of lastDocs.people.keys()) if (!seenPeople.has(id)) plan.peopleDeletes.push(id);

  const seenExpenses = new Set();
  for (const e of current.expenses || []) {
    seenExpenses.add(e.id);
    const body = localExpenseToCloud(e, peopleIds, fallbackRate);
    const prev = lastDocs.expenses.get(e.id);
    if (!prev || comparableExpense(prev) !== comparableExpense(body)) {
      plan.expenseUpserts.push({ id: e.id, body, isNew: !prev });
    }
  }
  for (const id of lastDocs.expenses.keys()) if (!seenExpenses.has(id)) plan.expenseDeletes.push(id);

  const seenHistory = new Set();
  for (const h of current.history || []) {
    seenHistory.add(h.id);
    const body = localHistoryToCloud(h, peopleIds);
    const prev = lastDocs.history.get(h.id);
    if (!prev || comparableHistory(prev) !== comparableHistory(body)) {
      plan.historyUpserts.push({ id: h.id, body, isNew: !prev });
    }
  }
  for (const id of lastDocs.history.keys()) if (!seenHistory.has(id)) plan.historyDeletes.push(id);
  return plan;
}

export function planIsEmpty(plan) {
  return !(
    plan.peopleUpserts.length ||
    plan.peopleDeletes.length ||
    plan.expenseUpserts.length ||
    plan.expenseDeletes.length ||
    plan.historyUpserts.length ||
    plan.historyDeletes.length
  );
}

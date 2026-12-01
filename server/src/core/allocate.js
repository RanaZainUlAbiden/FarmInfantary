/**
 * Which payment paid what, for ONE account.
 *
 * A pure function of the account's live entries, so the answer never depends on
 * the order things were typed in: a payment entered before its bill gives the
 * same result as one entered after. It is recomputed after every change, and an
 * unmatched remainder is simply the advance. No money moves here.
 *
 * 1. Entries that name a bill take from that bill first.
 * 2. Everything left matches oldest against oldest (date, then document number).
 *
 * @param {{entryId:number, docId:number, date:string, amount:number, settlesDocId:number|null}[]} entries
 *        amount > 0: they owe us. amount < 0: we owe them.
 * @returns {{debitEntryId:number, creditEntryId:number, amount:number}[]}
 */
export function allocate(entries) {
  const ordered = [...entries].sort((a, b) =>
    a.date < b.date ? -1 : a.date > b.date ? 1 : a.docId - b.docId);
  const left = new Map(ordered.map(e => [e.entryId, Math.abs(e.amount)]));
  const byDoc = new Map(ordered.map(e => [e.docId, e]));
  const result = [];
  const match = (a, b) => {
    const amount = Math.min(left.get(a.entryId), left.get(b.entryId));
    if (amount <= 0) return;
    left.set(a.entryId, left.get(a.entryId) - amount);
    left.set(b.entryId, left.get(b.entryId) - amount);
    const [debit, credit] = a.amount > 0 ? [a, b] : [b, a];
    result.push({ debitEntryId: debit.entryId, creditEntryId: credit.entryId, amount });
  };
  for (const entry of ordered) {
    if (entry.settlesDocId == null) continue;
    // A picked bill that is no longer live falls through to oldest-first.
    const target = byDoc.get(entry.settlesDocId);
    if (target && Math.sign(target.amount) !== Math.sign(entry.amount)) match(entry, target);
  }
  const debits = ordered.filter(e => e.amount > 0), credits = ordered.filter(e => e.amount < 0);
  for (let d = 0, c = 0; d < debits.length && c < credits.length;) {
    match(debits[d], credits[c]);
    if (left.get(debits[d].entryId) === 0) d++;
    if (left.get(credits[c].entryId) === 0) c++;
  }
  return result;
}

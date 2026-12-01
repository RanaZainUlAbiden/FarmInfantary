import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allocate } from '../src/core/allocate.js';
import { lineAmountPaisa, businessToday, businessDate, rupees, paisa } from '../src/core/values.js';
import { parseDocument } from '../src/core/documents.js';
import { CORE_TABLES, TENANT_TABLES } from '../../db/tenant-tables.mjs';

const entry = (entryId, date, amount, settlesDocId = null, docId = entryId) => ({ entryId, docId, date, amount, settlesDocId });
const pairs = rows => rows.map(r => `${r.debitEntryId}>${r.creditEntryId}:${r.amount}`).sort();
const open = (entries, rows) => entries.map(e => Math.abs(e.amount) -
  rows.filter(r => r.debitEntryId === e.entryId || r.creditEntryId === e.entryId).reduce((n, r) => n + r.amount, 0));

test('payments take the oldest bill first and the rest stays as an advance', () => {
  const entries = [entry(1, '2025-01-05', 300), entry(2, '2025-01-02', 200), entry(3, '2025-01-09', -600)];
  const rows = allocate(entries);
  assert.deepEqual(pairs(rows), ['1>3:300', '2>3:200']);
  assert.deepEqual(open(entries, rows), [0, 0, 100]);
});

test('typing order never changes the result, for either side of the ledger', () => {
  const entries = [entry(1, '2025-01-01', -500), entry(2, '2025-01-03', 300), entry(3, '2025-01-02', 100), entry(4, '2025-01-04', 400)];
  const expected = pairs(allocate(entries));
  for (const order of [[3, 2, 1, 0], [1, 3, 0, 2], [2, 0, 3, 1]]) {
    assert.deepEqual(pairs(allocate(order.map(i => entries[i]))), expected);
  }
  assert.deepEqual(pairs(allocate(entries.map(e => ({ ...e, amount: -e.amount })))),
    expected.map(p => p.replace(/^(\d+)>(\d+)/, '$2>$1')).sort());
});

test('a picked bill is paid first; its excess falls back to the oldest', () => {
  const entries = [entry(1, '2025-01-01', 200), entry(2, '2025-01-02', 100), entry(3, '2025-01-03', -150, 2)];
  assert.deepEqual(pairs(allocate(entries)), ['1>3:50', '2>3:100']);
});

test('a picked bill that is gone, or on the same side, is ignored', () => {
  assert.deepEqual(pairs(allocate([entry(1, '2025-01-01', 200), entry(3, '2025-01-03', -150, 99)])), ['1>3:150']);
  assert.deepEqual(pairs(allocate([entry(1, '2025-01-01', 200), entry(2, '2025-01-02', 100, 1)])), []);
});

test('open amounts always explain the balance', () => {
  let seed = 7;
  const random = n => (seed = (seed * 48271) % 2147483647) % n;
  for (let round = 0; round < 300; round++) {
    const entries = Array.from({ length: 1 + random(12) }, (_, i) => entry(i + 1, `2025-01-${String(1 + random(28)).padStart(2, '0')}`,
      (random(2) ? 1 : -1) * (1 + random(1000)), random(3) ? null : 1 + random(12)));
    const rows = allocate(entries), left = open(entries, rows);
    assert.ok(left.every(n => n >= 0));
    const side = sign => entries.reduce((n, e, i) => n + (Math.sign(e.amount) === sign ? left[i] : 0), 0);
    assert.equal(side(1) - side(-1), entries.reduce((n, e) => n + e.amount, 0));
    assert.ok(side(1) === 0 || side(-1) === 0, 'nothing stays unpaid while an advance is unused');
  }
});

test('one rounding rule: each line half-up to a paisa, with no floating point', () => {
  assert.equal(lineAmountPaisa('1', '100.5'), 101);
  assert.equal(lineAmountPaisa('1', '100.4999'), 100);
  assert.equal(lineAmountPaisa('0.2', '525000'), 105000);       // 10 kg of a 50 kg bag
  assert.equal(lineAmountPaisa('1.005', '100'), 101);           // 100.5 exactly; floats give 100
  assert.equal(lineAmountPaisa('3', '33.333333'), 100);
  for (const bad of [1, '-1', '1e3', '1.1234567', ' 1', '']) assert.throws(() => lineAmountPaisa(bad, '1'));
});

test('money is a positive whole number of paisa', () => {
  assert.equal(paisa(1), 1);
  for (const bad of [0, -5, 1.5, '100', NaN, 1e13, null]) assert.throws(() => paisa(bad));
  assert.equal(rupees(5), 'Rs. 0.05');
  assert.equal(rupees(-123456), '-Rs. 1234.56');
});

test('business dates are Pakistan calendar dates', () => {
  assert.equal(businessToday(new Date('2025-03-31T18:59:59Z')), '2025-03-31');
  assert.equal(businessToday(new Date('2025-03-31T19:00:00Z')), '2025-04-01');
  assert.equal(businessDate('2024-02-29'), '2024-02-29');
  for (const bad of ['2025-02-29', '2025-13-01', '25-01-01', '2025-1-1', '2025-01-01T00:00:00Z', null]) {
    assert.throws(() => businessDate(bad));
  }
});

test('a request body cannot add fields, post a sale, or turn a bank payment into cash', () => {
  const base = { kind: 'payment', date: '2025-01-01', amountPaisa: 100, requestId: 'a'.repeat(16), accountId: 1 };
  assert.deepEqual(parseDocument({ ...base, from: { place: 'cash' } }).needs, ['money.pay']);
  assert.deepEqual(parseDocument({ ...base, from: { place: 'cash' }, replaces: { docId: 1, reason: 'typo' } }).needs,
    ['money.pay', 'money.void']);
  for (const bad of [
    { ...base }, { ...base, from: { place: 'bank' } }, { ...base, from: { place: 'cash', bankAccountId: 2 } },
    { ...base, from: { place: 'cash' }, farmId: 2 }, { ...base, from: { place: 'cash' }, to: { place: 'cash' } },
    { ...base, kind: 'sale' }, { ...base, kind: 'purchase' }, { ...base, kind: '__proto__' }, { ...base, kind: 'toString' },
    { ...base, from: { place: 'cash' }, date: '2999-01-01' },
    { ...base, from: { place: 'cash' }, replaces: { docId: 1, reason: '  ' } },
  ]) assert.throws(() => parseDocument(bad), JSON.stringify(bad));
});

test('the old SQL endpoint list never contains a 2.0 table', () => {
  assert.ok(CORE_TABLES.every(t => t.startsWith('core_')));
  assert.ok(TENANT_TABLES.every(t => !t.startsWith('core_')));
});

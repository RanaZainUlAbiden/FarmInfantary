import { test } from 'node:test';
import assert from 'node:assert/strict';
import { thousandths, toBaseMilli, milliText, inUnits, shareOf, eggCount } from '../src/core/quantity.js';
import { parseStockDocument, parseProduct } from '../src/core/stock-documents.js';

test('quantities are exact thousandths and never rounded', () => {
  assert.equal(thousandths('0.001'), 1);
  assert.equal(thousandths('12.5'), 12500);
  for (const bad of ['0', '0.0001', '-1', '1e3', '01', '1.', 1, '', null]) assert.throws(() => thousandths(bad), String(bad));
  assert.equal(toBaseMilli('10', 1000), 10000);          // 10 kg
  assert.equal(toBaseMilli('0.2', 50000), 10000);        // 0.2 of a 50 kg bag is the same 10 kg
  assert.equal(toBaseMilli('250', 1), 250000 / 1000);    // a unit of one thousandth
  assert.throws(() => toBaseMilli('0.001', 1500), /finely/);
  assert.equal(milliText(10000), '10'); assert.equal(milliText(1), '0.001'); assert.equal(milliText(-12500), '-12.5');
  assert.deepEqual(inUnits(110000, 50000), { whole: 2, looseMilli: 10000 });
});

test('shares of a cost add back to the whole, however it is split', () => {
  assert.equal(shareOf(525000, 10000, 50000), 105000);
  let seed = 11;
  const random = n => (seed = (seed * 48271) % 2147483647) % n;
  for (let round = 0; round < 500; round++) {
    let quantity = 1 + random(100000), cost = random(100000000);
    const total = cost;
    let taken = 0;
    while (quantity) {
      const part = 1 + random(quantity), share = shareOf(cost, part, quantity);
      assert.ok(share >= 0 && share <= cost);
      quantity -= part; cost -= share; taken += share;
    }
    assert.equal(cost, 0); assert.equal(taken, total);
  }
  assert.equal(shareOf(999_999_999_999, 999_999_999_998, 999_999_999_999), 999_999_999_998, 'no floating point drift');
  assert.throws(() => shareOf(10, 0, 5)); assert.throws(() => shareOf(10, 6, 5));
});

test('egg counts are true egg counts', () => {
  assert.equal(eggCount({ cartons: 2, trays: 3, loose: 7 }, 360), 817);
  assert.equal(eggCount({ cartons: 2, trays: 0, loose: 0 }, 180), 360);
});

test('a stock request cannot send costs, totals, lots of its own for returns, or sales', () => {
  const base = { date: '2025-01-01', requestId: 'b'.repeat(16) };
  const line = { productId: 1, unit: 'kg', quantity: '1' };
  const purchase = { ...base, kind: 'purchase', accountId: 1, lines: [{ ...line, ratePaisa: '100' }] };
  assert.deepEqual(parseStockDocument(purchase).needs, ['stock.purchase']);
  const paying = { ...purchase, payment: { from: { place: 'cash' }, amountPaisa: 5, requestId: 'c'.repeat(16) } };
  assert.deepEqual(parseStockDocument(paying).needs, ['stock.purchase', 'money.pay']);
  for (const bad of [
    { ...base, kind: 'sale', lines: [line] },
    { ...base, kind: 'farm_issue', lines: [{ ...line, costPaisa: 1 }] },
    { ...base, kind: 'farm_issue', lines: [{ ...line, ratePaisa: '1' }] },
    { ...base, kind: 'farm_issue', amountPaisa: 5, lines: [line] },
    { ...purchase, lines: [{ ...line }] },
    { ...purchase, lines: [{ ...line, ratePaisa: '0' }] },
    { ...purchase, lines: [{ ...line, ratePaisa: '5', free: true }] },
    { ...purchase, lines: [] },
    { ...base, kind: 'opening_stock', lines: [{ ...line, ratePaisa: '0' }] },
    { ...base, kind: 'farm_return', sourceDocId: 1, lines: [{ sourceLineId: 1, unit: 'kg', quantity: '1', lotId: 2 }] },
    { ...paying, payment: { ...paying.payment, requestId: base.requestId } },
    { ...paying, payment: { ...paying.payment, from: { place: 'bank' } } },
    { ...paying, replaces: { docId: 1, reason: 'x' } },
    { ...base, kind: 'egg_collection', lines: [{ grade: 'large', loose: 1 }] },
    { ...base, kind: 'egg_collection', lines: [{ grade: 'normal', loose: 1.5 }] },
    { ...base, kind: 'egg_collection', lines: [{ grade: 'normal' }] },
    { ...base, kind: 'egg_collection', lines: [{ grade: 'normal', loose: 1 }, { grade: 'normal', loose: 1 }] },
  ]) assert.throws(() => parseStockDocument(bad), JSON.stringify(bad));
});

test('a product always has its base unit and exactly one stock unit', () => {
  const made = parseProduct({ name: 'Feed', category: 'feed', baseUnit: 'kg', units: [{ name: 'bag', size: '50', stockUnit: true }] });
  assert.deepEqual(made.units.map(u => [u.name, u.sizeMilli, u.stockUnit]), [['bag', 50000, true], ['kg', 1000, false]]);
  assert.equal(parseProduct({ name: 'Chicks', category: 'chicks', baseUnit: 'chick' }).units[0].stockUnit, true);
  for (const units of [[{ name: 'kg', size: '2' }], [{ name: 'a', size: '1', stockUnit: true }, { name: 'b', size: '2', stockUnit: true }],
    [{ name: 'bag', size: '50' }, { name: 'BAG', size: '40' }], [{ name: 'bag', size: '0' }]]) {
    assert.throws(() => parseProduct({ name: 'x', category: 'feed', baseUnit: 'kg', units }), JSON.stringify(units));
  }
});

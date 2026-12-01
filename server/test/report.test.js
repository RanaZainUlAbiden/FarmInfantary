import test from 'node:test';
import assert from 'node:assert/strict';
import { figures, signedShare, profitOnReceived, splitByValue, ushrAmount } from '../src/core/report-figures.js';

test('profit is income lines less cost lines, and an unknown line is refused', () => {
  const r = figures([{ line: 'birdSales', amount: 1000 }, { line: 'birdSales', amount: 5 }, { line: 'feedCost', amount: 300 }]);
  assert.deepEqual([r.incomePaisa, r.costPaisa, r.profitPaisa, r.lines.birdSales, r.lines.wages], [1005, 300, 705, 1005, 0]);
  assert.throws(() => figures([{ line: 'personal', amount: 1 }]), /Unknown profit line/);
});

test('profit on money received matches the cost to the share paid', () => {
  // Sold for 1000, cost 600, 250 still unpaid: three quarters of the 400 profit.
  assert.equal(profitOnReceived(1000, 600, 250), 300);
  assert.equal(profitOnReceived(1000, 600, 0), 400);
  assert.equal(profitOnReceived(1000, 600, 1000), 0);
  // A part-paid sale at a loss is never shown against its full cost.
  assert.equal(profitOnReceived(1000, 1400, 500), -200);
  assert.equal(profitOnReceived(0, 50, 0), -50);
});

test('shares are half-up on their size, in both directions', () => {
  assert.equal(signedShare(5, 1, 2), 3);
  assert.equal(signedShare(-5, 1, 2), -3);
  assert.equal(signedShare(100, 0, 5), 0);
  assert.equal(signedShare(100, 9, 5), 100);
});

test('an unpaid egg bill splits across batches without losing a paisa', () => {
  const parts = splitByValue(100, [{ value: 1 }, { value: 1 }, { value: 1 }]);
  assert.equal(parts.reduce((n, p) => n + p.share, 0), 100);
  assert.deepEqual(splitByValue(0, [{ value: 5 }]).map(p => p.share), [0]);
});

test('ushr is a share of profit only, half-up, and exact on large figures', () => {
  assert.equal(ushrAmount(8_140_000, 5000), 407_000);
  assert.equal(ushrAmount(10, 5000), 1);
  assert.equal(ushrAmount(-500, 5000), 0);
  assert.equal(ushrAmount(0, 5000), 0);
  assert.equal(ushrAmount(900_000_000_000_001, 100_000), 900_000_000_000_001);
});

/**
 * Sales. MONEY AND STOCK CRITICAL.
 *
 * Each planner works out what a sale takes from stock, what it costs and what the
 * buyer then owes, without writing. `postDocument` saves all of it together.
 * Totals are always worked out here, never accepted from the browser.
 */
import { planIssue, sourceDocument, takeBack } from './stock.js';
import { milliText, shareOf, eggCount, EGGS_PER_TRAY } from './quantity.js';
import { fail, lineAmountPaisa, MAX_PAISA } from './values.js';

async function buyer(c, farmId, accountId) {
  const row = (await c.query('SELECT kind FROM core_accounts WHERE farm_id=$1 AND account_id=$2', [farmId, accountId])).rows[0];
  if (!row) fail(404, 'Account not found.');
  if (!['customer', 'broker'].includes(row.kind)) fail(400, 'Choose a customer or a broker.');
}

/** The buyer owes the total. Free goods make no ledger entry. */
const owed = (accountId, amount, settlesDocId = null) => amount ? [{ accountId, amount, settlesDocId }] : [];

const priced = (quantity, ratePaisa, what) => {
  const amount = lineAmountPaisa(quantity, ratePaisa);
  if (/[1-9]/.test(ratePaisa) && amount === 0) fail(400, `The price of ${what} rounds to nothing. Check the rate.`);
  return amount;
};

function saleTotal(amounts) {
  const total = amounts.reduce((a, b) => a + b, 0);
  if (!Number.isSafeInteger(total) || total > MAX_PAISA) fail(400, 'This total is too large.');
  return total;
}

/** Feed, medicine and chicks: cost from the lots used, value from the entered price. */
async function planProductSale(c, farmId, spec) {
  await buyer(c, farmId, spec.accountId);
  const plan = await planIssue(c, farmId, spec);
  plan.lines.forEach((line, i) => {
    const input = spec.stock.lines[i];
    line.rate = input.ratePaisa;
    line.salePaisa = input.free ? 0 : priced(input.quantity, input.ratePaisa, 'a product');
    if (!input.free && line.salePaisa === 0) fail(400, 'Enter a selling price, or mark the line as free.');
  });
  const amount = saleTotal(plan.lines.map(l => l.salePaisa));
  if (!amount) fail(400, 'A sale needs a total above zero.');
  return { ...plan, amount, partyId: spec.accountId, accounts: owed(spec.accountId, amount) };
}

/**
 * Goods back from a buyer: stock returns to the lots it left at its old cost, and
 * the buyer's account falls by the same share of what they were charged. No money
 * moves; if they had already paid, the difference is now their advance.
 */
async function planSalesReturn(c, farmId, spec) {
  const sale = await sourceDocument(c, farmId, spec.stock.sourceDocId, 'sale', spec.date, 'Sale');
  const lines = await takeBack(c, farmId, spec, sale, 'sale');
  if (!lines.length) fail(400, 'Enter what came back.');
  const left = new Map();
  for (const line of lines) {
    if (!left.has(line.sourceLineId)) {
      left.set(line.sourceLineId, (await c.query(`SELECT
          (o.quantity_milli - COALESCE(SUM(r.quantity_milli) FILTER (WHERE d.doc_id IS NOT NULL),0))::bigint AS quantity,
          (o.sale_paisa - COALESCE(SUM(r.sale_paisa) FILTER (WHERE d.doc_id IS NOT NULL),0))::bigint AS value
        FROM core_stock_lines o
        LEFT JOIN core_stock_lines r ON r.farm_id=o.farm_id AND r.source_line_id=o.line_id
        LEFT JOIN core_documents d ON d.farm_id=r.farm_id AND d.doc_id=r.doc_id AND d.voided_at IS NULL
        WHERE o.farm_id=$1 AND o.line_id=$2 GROUP BY o.line_id`, [farmId, line.sourceLineId])).rows[0]);
    }
    const open = left.get(line.sourceLineId);
    line.salePaisa = shareOf(open.value, line.quantityMilli, open.quantity);
    open.quantity -= line.quantityMilli; open.value -= line.salePaisa;
  }
  const amount = saleTotal(lines.map(l => l.salePaisa));
  return { amount, lines, partyId: sale.party_account_id,
    accounts: amount ? [{ accountId: sale.party_account_id, amount: -amount, settlesDocId: sale.doc_id }] : [] };
}

/**
 * Eggs of one type still in the store, oldest first, as {batchId, date, eggs}.
 * Everything already taken from a batch is counted against its oldest eggs.
 * Only eggs that had arrived by `date` can be used.
 */
export async function eggPool(c, farmId, grade, date) {
  const rows = (await c.query(`SELECT m.batch_id AS "batchId",d.business_date AS date,m.eggs
    FROM core_egg_moves m JOIN core_documents d ON d.farm_id=m.farm_id AND d.doc_id=m.doc_id AND d.voided_at IS NULL
    WHERE m.farm_id=$1 AND m.grade=$2 ORDER BY d.business_date,d.doc_id,m.egg_move_id`, [farmId, grade])).rows;
  const taken = new Map();
  for (const r of rows) if (r.eggs < 0) taken.set(r.batchId, (taken.get(r.batchId) ?? 0) - r.eggs);
  const pool = [];
  for (const r of rows) {
    if (r.eggs < 0) continue;
    const used = Math.min(taken.get(r.batchId) ?? 0, r.eggs);
    taken.set(r.batchId, (taken.get(r.batchId) ?? 0) - used);
    if (r.eggs > used && r.date <= date) pool.push({ batchId: r.batchId, eggs: r.eggs - used });
  }
  return pool;
}

const gradeName = grade => grade[0].toUpperCase() + grade.slice(1);

async function planEggSale(c, farmId, spec) {
  await buyer(c, farmId, spec.accountId);
  const pools = new Map(), moves = new Map(), saleLines = [];
  for (const input of spec.stock.lines) {
    const pack = input.basis === 'tray' ? EGGS_PER_TRAY : input.basis === 'carton' ? input.eggsPerCarton : 1;
    const eggs = input.quantity * pack;
    const amount = priced(String(input.quantity), input.ratePaisa, 'eggs');
    if (!amount) fail(400, 'Enter the egg rate.');
    if (!pools.has(input.grade)) pools.set(input.grade, await eggPool(c, farmId, input.grade, spec.date));
    let sources = pools.get(input.grade).filter(p => p.eggs > 0);
    if (input.batchId !== null) sources = sources.filter(p => p.batchId === input.batchId);
    const available = sources.reduce((n, p) => n + p.eggs, 0);
    if (available < eggs) fail(409, `Not enough ${gradeName(input.grade)} eggs on that date. In stock: ${available}.`);
    // The line's value is split across the batches it came from, to the paisa.
    let remaining = eggs, value = amount;
    for (const source of sources) {
      if (!remaining) break;
      const take = Math.min(remaining, source.eggs);
      const share = shareOf(value, take, remaining);
      source.eggs -= take; remaining -= take; value -= share;
      const key = `${source.batchId}:${input.grade}`;
      const move = moves.get(key) ?? { batchId: source.batchId, grade: input.grade, cartons: 0, trays: 0, loose: 0,
        eggsPerCarton: 360, eggs: 0, salePaisa: 0 };
      move.eggs -= take; move.loose += take; move.salePaisa += share;
      moves.set(key, move);
    }
    saleLines.push({ item: 'egg', grade: input.grade, basis: input.basis, quantity: input.quantity,
      eggsPerCarton: input.basis === 'carton' ? input.eggsPerCarton : null, eggs, ratePaisa: input.ratePaisa, amount });
  }
  const amount = saleTotal(saleLines.map(l => l.amount));
  return { amount, lines: [], eggs: [...moves.values()], saleLines, partyId: spec.accountId, accounts: owed(spec.accountId, amount) };
}

/**
 * An egg return is a SWAP, never a refund: the same number of Normal eggs is
 * handed back from the same batch. Returned Goli, Dirty and Jumbo go back into
 * stock; returned Broken eggs are waste. No money and no account changes.
 */
async function planEggReturn(c, farmId, spec) {
  const batchId = spec.tags?.batchId;
  if (!batchId) fail(400, 'Choose the farm and batch of these eggs.');
  if (!(await c.query('SELECT 1 FROM batches WHERE farm_id=$1 AND batch_id=$2', [farmId, batchId])).rowCount) fail(404, 'Batch not found.');
  if (spec.stock.accountId !== null) await buyer(c, farmId, spec.stock.accountId);
  const perCarton = spec.stock.eggsPerCarton;
  const returned = spec.stock.lines.map(l => ({ ...l, eggs: eggCount(l, perCarton) }));
  const total = returned.reduce((n, l) => n + l.eggs, 0);
  const normal = (await eggPool(c, farmId, 'normal', spec.date)).filter(p => p.batchId === batchId).reduce((n, p) => n + p.eggs, 0);
  if (normal < total) fail(409, `Only ${normal} Normal eggs from this batch are in stock, so ${total} cannot be handed over.`);
  const move = (grade, line, eggs) => ({ batchId, grade, cartons: line.cartons, trays: line.trays, loose: line.loose,
    eggsPerCarton: perCarton, eggs });
  return { amount: 0, lines: [], accounts: [], partyId: spec.stock.accountId,
    eggs: [move('normal', { cartons: 0, trays: 0, loose: total }, -total),
      ...returned.filter(l => l.grade !== 'broken').map(l => move(l.grade, l, l.eggs))] };
}

/** Bird weight = loaded vehicle - empty vehicle; total = bird weight x rate. */
function weighed(input) {
  const net = input.loadedWeight - input.emptyWeight;
  if (net <= 0) fail(400, 'The loaded weight must be more than the empty weight.');
  return net;
}

async function planBirdSale(c, farmId, spec) {
  await buyer(c, farmId, spec.accountId);
  const flockId = spec.tags?.flockId;
  if (!flockId) fail(400, 'Choose the farm and flock these birds came from.');
  const flock = (await c.query('SELECT start_date FROM flocks WHERE farm_id=$1 AND flock_id=$2', [farmId, flockId])).rows[0];
  if (!flock) fail(404, 'Flock not found.');
  if (spec.date < flock.start_date) fail(400, 'The date is before this flock started.');
  const [input] = spec.stock.lines, net = weighed(input);
  const amount = priced(milliText(net), input.ratePaisa, 'the birds');
  if (!amount) fail(400, 'Enter the rate per kg.');
  return { amount, lines: [], partyId: spec.accountId, accounts: owed(spec.accountId, amount),
    saleLines: [{ item: 'bird', basis: 'kg', emptyWeight: input.emptyWeight, loadedWeight: input.loadedWeight,
      netWeight: net, ratePaisa: input.ratePaisa, amount }] };
}

/** Hens left in a batch: placed, less deaths recorded in Flock Health, less hens sold. */
export async function hensAlive(c, farmId, batchId) {
  return (await c.query(`SELECT (b.initial_birds
      - COALESCE((SELECT SUM(o.hens_sold) FROM core_group_openings o WHERE o.farm_id=b.farm_id AND o.batch_id=b.batch_id AND o.voided_at IS NULL),0)
      - COALESCE((SELECT SUM(h.mortality) FROM core_health_days h WHERE h.farm_id=b.farm_id AND h.batch_id=b.batch_id AND h.is_removed=0),0)
      - COALESCE((SELECT SUM(s.hens) FROM core_sale_lines s
          JOIN core_documents d ON d.farm_id=s.farm_id AND d.doc_id=s.doc_id AND d.voided_at IS NULL
          WHERE d.farm_id=b.farm_id AND d.batch_id=b.batch_id AND s.item='hen'),0))::bigint AS alive,b.start_date
    FROM batches b WHERE b.farm_id=$1 AND b.batch_id=$2`, [farmId, batchId])).rows[0] ?? fail(404, 'Batch not found.');
}

async function planHenSale(c, farmId, spec) {
  await buyer(c, farmId, spec.accountId);
  const batchId = spec.tags?.batchId;
  if (!batchId) fail(400, 'Choose the farm and batch these hens came from.');
  const batch = await hensAlive(c, farmId, batchId);
  if (spec.date < batch.start_date) fail(400, 'The date is before this batch started.');
  const [input] = spec.stock.lines;
  if (input.hens > batch.alive) fail(409, `Only ${Math.max(0, batch.alive)} hens are left in this batch.`);
  const net = input.basis === 'kg' ? weighed(input) : null;
  const amount = priced(input.basis === 'kg' ? milliText(net) : String(input.hens), input.ratePaisa, 'the hens');
  if (!amount) fail(400, 'Enter the rate.');
  return { amount, lines: [], partyId: spec.accountId, accounts: owed(spec.accountId, amount),
    saleLines: [{ item: 'hen', basis: input.basis, hens: input.hens, emptyWeight: input.basis === 'kg' ? input.emptyWeight : null,
      loadedWeight: input.basis === 'kg' ? input.loadedWeight : null, netWeight: net, ratePaisa: input.ratePaisa, amount }] };
}

const planners = {
  sale: planProductSale, sales_return: planSalesReturn, egg_sale: planEggSale, egg_return: planEggReturn,
  bird_sale: planBirdSale, hen_sale: planHenSale,
};

export const planSales = (c, farmId, spec) => planners[spec.kind](c, farmId, spec);

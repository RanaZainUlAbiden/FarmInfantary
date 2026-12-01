/**
 * Rules for expenses, other income, wages, personal expenses, ushr payments and
 * assets. MONEY CRITICAL.
 *
 * What each one changes, and nothing else:
 *   expense           money out, OR we owe an account     (business expense)
 *   wage              we owe the worker                   (business expense)
 *   other_income      money in, OR an account owes us     (business income)
 *   personal_expense  money out                           (NOT a business expense)
 *   ushr_payment      money out                           (NOT a business expense)
 *   asset_purchase    money out, OR we owe the seller     (neither)
 *   asset_opening     nothing: it was owned already       (neither)
 *   asset_sale        money in, OR the buyer owes us      (neither)
 */
import { fail, rupees } from './values.js';

export const BUSINESS_EXPENSE_KINDS = Object.freeze(['expense', 'wage']);
export const BUSINESS_INCOME_KINDS = Object.freeze(['other_income']);
export const CATEGORY_TYPE = Object.freeze({ expense: 'expense', other_income: 'income', personal_expense: 'personal' });
/** Which accounts each kind may put a debt on. */
export const ACCOUNT_KINDS_FOR = Object.freeze({
  expense: ['supplier', 'other'], other_income: ['customer', 'broker', 'other'], wage: ['worker'],
  asset_purchase: ['supplier', 'other'], asset_sale: ['customer', 'broker', 'other'],
});
const OWNING = ['asset_purchase', 'asset_opening'];

export async function checkOtherMoney(c, farmId, spec) {
  const type = CATEGORY_TYPE[spec.kind];
  if (type) {
    const row = (await c.query('SELECT type,is_active FROM core_categories WHERE farm_id=$1 AND category_id=$2',
      [farmId, spec.categoryId])).rows[0];
    if (!row || row.type !== type) fail(404, 'Category not found.');
    if (!row.is_active) fail(409, 'This category is no longer in use.');
  }
  if (spec.kind === 'ushr_payment') {
    // Ushr is for a broiler flock.
    if (!spec.tags?.flockId) fail(400, 'Choose the farm and flock this ushr is for.');
    const saved = (await c.query(`SELECT a.amount_paisa - COALESCE((SELECT SUM(d.amount_paisa) FROM core_documents d
          WHERE d.farm_id=a.farm_id AND d.flock_id=a.flock_id AND d.kind='ushr_payment' AND d.voided_at IS NULL),0)::bigint AS due
        FROM core_ushr_assessments a WHERE a.farm_id=$1 AND a.flock_id=$2 AND a.voided_at IS NULL`,
    [farmId, spec.tags.flockId])).rows[0];
    if (saved && spec.amount > saved.due) {
      fail(409, `This is more than the ushr still due for this flock: ${rupees(Math.max(0, Number(saved.due)))}.`);
    }
  }
  if (!['asset_purchase', 'asset_opening', 'asset_sale'].includes(spec.kind)) return;
  if (!(await c.query('SELECT 1 FROM core_assets WHERE farm_id=$1 AND asset_id=$2', [farmId, spec.assetId])).rowCount) {
    fail(404, 'Asset not found.');
  }
  const live = (await c.query(`SELECT kind,business_date FROM core_documents WHERE farm_id=$1 AND asset_id=$2 AND voided_at IS NULL`,
    [farmId, spec.assetId])).rows;
  const owned = live.find(d => OWNING.includes(d.kind));
  if (OWNING.includes(spec.kind)) {
    if (owned) fail(409, 'This asset already has a price entry. Correct or void it first.');
    if (live.some(d => d.kind === 'asset_sale' && d.business_date < spec.date)) fail(400, 'The asset cannot be bought after it was sold.');
  } else {
    if (!owned) fail(409, 'Enter what this asset cost before selling it.');
    if (spec.date < owned.business_date) fail(400, 'The sale cannot be before the asset was bought.');
    if (live.some(d => d.kind === 'asset_sale')) fail(409, 'This asset is already sold.');
  }
}

/**
 * Run after everything in a transaction is written: a sold asset must still have
 * a cost, dated no later than the sale. So a cost cannot be voided from under
 * its sale, while correcting it in one step is allowed.
 */
export async function checkAssetsAfter(c, farmId, assetIds) {
  for (const assetId of assetIds) {
    const live = (await c.query(`SELECT kind,business_date FROM core_documents
      WHERE farm_id=$1 AND asset_id=$2 AND voided_at IS NULL`, [farmId, assetId])).rows;
    const sale = live.find(d => d.kind === 'asset_sale');
    if (sale && !live.some(d => OWNING.includes(d.kind) && d.business_date <= sale.business_date)) {
      fail(409, 'This asset is sold. Void the sale first, or correct the cost with a date on or before the sale.');
    }
  }
}

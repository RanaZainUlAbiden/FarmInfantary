/**
 * 2.0 permissions. SECURITY CRITICAL.
 *
 * One named action each, so roles can be built from them once they are agreed.
 * The owner (farm_admin) has all of them. Staff have only what the owner granted,
 * read fresh on every request, so removing a grant takes effect at once. The
 * platform administrator has none: it has no access to business records.
 */
export const PERMISSIONS = Object.freeze([
  'accounts.view',   // customer, supplier, broker, worker and other ledgers
  'accounts.manage', // add and edit those accounts
  'banks.manage',    // add and edit the company's bank accounts
  'money.view',      // cash and bank balances, the money book, documents
  'money.receive',
  'money.pay',
  'money.transfer',
  'money.opening',   // opening balances and cash added by the owner
  'money.void',      // void or replace a saved document
  'history.view',
  // Stock. Quantities and money are separate: someone may see or record
  // quantities (a farm login) without seeing any cost or price.
  'stock.view',
  'costs.view',      // what stock cost, and what each flock or batch was charged
  'stock.manage',    // products, units and selling prices
  'stock.opening',
  'stock.purchase',  // purchases and purchase returns
  'stock.issue',     // issue to farm and return from farm
  'stock.void',
  'eggs.collect',
  // Sales are recorded by office staff in Distribution.
  'sales.view',
  'sales.create',
  'sales.void',
  // Other money. Recording one that moves cash or bank also needs money.pay or
  // money.receive.
  'expenses.manage',
  'income.manage',
  'wages.record',
  'assets.manage',
  'personal.manage', // the owner's personal expenses and ushr payments
  'notes.manage',    // the private Debt Payment notebook
  // Farm work. None of these can create or show money.
  'farm.view',
  'farm.record',     // daily health, medicine and vaccine use
  'farm.manage',     // farms, flocks and batches
  // Profit reports show sales, costs, wages and expenses together.
  'reports.view',
]);

export async function loadPermissions(pool, actor) {
  if (actor?.role === 'farm_admin') return new Set(PERMISSIONS);
  if (actor?.role !== 'staff') return new Set();
  const { rows } = await pool.query(
    'SELECT permission FROM core_permissions WHERE user_id=$1 AND farm_id=$2',
    [actor.userId, actor.farmId]);
  return new Set(rows.map(r => r.permission).filter(p => PERMISSIONS.includes(p)));
}

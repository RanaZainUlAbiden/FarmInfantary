/**
 * Which screen a saved document belongs to. Only that screen may void or correct
 * it, so each void is checked against the right permission.
 */
export const SALE_KINDS = Object.freeze(['sale', 'sales_return', 'bird_sale', 'egg_sale', 'hen_sale', 'egg_return']);
const ALWAYS_SALES = ['sales_return', 'bird_sale', 'egg_sale', 'hen_sale', 'egg_return'];
const ALWAYS_STOCK = ['opening_stock', 'purchase_return', 'farm_issue', 'farm_return', 'egg_collection', 'opening_eggs'];
export const DOMAIN_NAMES = Object.freeze({ money: 'money', stock: 'stock', sales: 'sales' });

export async function domainOf(c, farmId, doc) {
  if (ALWAYS_SALES.includes(doc.kind)) return 'sales';
  if (ALWAYS_STOCK.includes(doc.kind)) return 'stock';
  if (doc.kind !== 'sale' && doc.kind !== 'purchase') return 'money';
  // A bill with goods belongs with the goods; a bare ledger bill is money only.
  const goods = (await c.query('SELECT 1 FROM core_stock_lines WHERE farm_id=$1 AND doc_id=$2 LIMIT 1', [farmId, doc.doc_id])).rowCount;
  if (!goods) return 'money';
  return doc.kind === 'sale' ? 'sales' : 'stock';
}

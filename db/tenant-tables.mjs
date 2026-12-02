// [Codex] Explicit business boundary. Never derive runtime grants from all tables
// in a schema: users, sessions and future platform tables must stay excluded.
export const TENANT_TABLES = Object.freeze([
  'app_settings','asset_payments','assets','balance','bank_accounts','bank_ledger',
  'batch_transactions','batches','bill_items','bills','brokers','broker_payments','categories',
  'chick_entries','chick_traders','customer_ledger','customer_payments','customers',
  'debt_records','egg_collection','egg_sales','expense_categories','expense_ledger',
  'expenses','farm_units','farms','feed_entries','feed_traders','flock_health','flocks',
  'hen_sales','income','internal_settlements','internal_transfers','labour',
  'labour_payments','layer_health','layer_ledger_entries','layer_ledgers',
  'layer_mortality','ledger_entries','ledgers','loan_payments','loans',
  'medicine_entries','medicine_traders','payment_vouchers','personal_expenses',
  'product_batches','products','purchase_orders','purchase_returns','receive_vouchers',
  'sales','sales_orders','sales_return_items','sales_returns','supplier_ledger',
  'suppliers','vaccinations',
]);
export const BUSINESS_TABLES = Object.freeze(TENANT_TABLES.filter(name => name !== 'farms'));
export const EXCLUDED_TABLES = Object.freeze(['core_permissions','activation','users','auth_sessions','auth_login_limits','permission_catalogue','user_permissions','audit_events','farm_security','auth_delete_grants','auth_events','platform_backup_reports','platform_tokens','platform_state','platform_deploys']);
export const FARM_READ_COLUMNS = Object.freeze(['farm_id','farm_name','business_type','created_at','status']);
// 2.0 tables. NEVER add them to TENANT_TABLES: that list is what the old raw SQL
// endpoint can reach. The runtime login gets SELECT and INSERT, UPDATE on the
// listed columns only, and DELETE only on derived rows.
export const CORE_GRANTS = Object.freeze({
  core_bank_accounts: { identity: 'bank_account_id', update: ['name','bank_name','account_number','is_active','version'], remove: false },
  core_accounts: { identity: 'account_id', update: ['name','phone','notes','is_active','version','linked_account_id'], remove: false },
  core_documents: { identity: 'doc_id', update: ['voided_at','voided_by','void_reason'], remove: false },
  core_money_entries: { identity: 'entry_id', update: [], remove: false },
  core_account_entries: { identity: 'entry_id', update: [], remove: false },
  core_allocations: { identity: null, update: [], remove: true },
  core_history: { identity: 'history_id', update: [], remove: false },
  core_products: { identity: 'product_id', update: ['name','category','is_active','version'], remove: false },
  core_product_units: { identity: 'unit_row_id', update: ['name','size_milli','sale_price_paisa','is_stock_unit','is_active'], remove: false },
  core_stock_lines: { identity: 'line_id', update: [], remove: false },
  core_lots: { identity: 'lot_id', update: [], remove: false },
  core_stock_moves: { identity: 'move_id', update: [], remove: false },
  core_egg_moves: { identity: 'egg_move_id', update: [], remove: false },
  core_sale_lines: { identity: 'sale_line_id', update: [], remove: false },
  core_categories: { identity: 'category_id', update: ['name','is_active','version'], remove: false },
  core_assets: { identity: 'asset_id', update: ['name','notes','version'], remove: false },
  core_debt_notes: { identity: 'note_id', update: ['person','phone','note_date','amount_paisa','status','notes','is_archived','version'], remove: false },
  core_health_days: { identity: 'health_day_id', update: ['day_number','business_date','total_birds','mortality','feed_bags_milli','avg_weight_milli','fcr_manual_milli','notes','is_removed','version'], remove: false },
  core_group_openings: { identity: 'opening_id', update: ['voided_at','voided_by','void_reason'], remove: false },
  core_ushr_assessments: { identity: 'assessment_id', update: ['voided_at','voided_by','void_reason'], remove: false },
  core_farm_records: { identity: 'record_id', update: ['is_removed'], remove: false },
});
export const CORE_TABLES = Object.freeze(Object.keys(CORE_GRANTS));
export const sqlIdentifier = value => {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(value)) throw new Error('Invalid database identifier.');
  return '"' + value + '"';
};

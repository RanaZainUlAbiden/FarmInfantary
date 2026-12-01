/**
 * /api/company farm work: farms, flocks, batches, daily health, medicine and
 * vaccine use, and view-only farm reports. SECURITY CRITICAL.
 *
 * NO ACTION IN THIS FILE CAN CREATE A MONEY, ACCOUNT OR STOCK ENTRY, and no
 * response from it carries a cost, price or amount.
 */
import { history } from './ledger.js';
import { autoFcr, shownFcr, latestFcr, feedPerDozen, feedThroughDay, sheetTotals } from './farm-figures.js';
import { thousandths } from './quantity.js';
import { fail, fields, id, text, businessDate, businessToday, requestId } from './values.js';

const MODULES = ['broiler', 'layer'];
/** Which module a business bundle includes. */
const allowedModules = type => type === 'all' || type === 'distribution' ? MODULES
  : type === 'layer' || type === 'layer_distribution' ? ['layer'] : ['broiler'];

const whole = (value, label, max = 10_000_000) => {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) fail(400, `Enter ${label} as a whole number.`);
  return value;
};
/** An optional quantity typed as text; blank or "0" is zero. */
const optionalQuantity = (value, label, max) =>
  value === undefined || value === null || value === '' || /^0(\.0{1,3})?$/.test(value) ? 0 : thousandths(value, label, max);
const pastDate = value => {
  const date = businessDate(value);
  if (date > businessToday()) fail(400, 'The date cannot be after today in Pakistan.');
  return date;
};

export function registerFarmRoutes(app, { scope, need, needAny, read, write }) {
  const moduleOf = (req, value) => {
    if (!MODULES.includes(value)) fail(400, 'Choose broiler or layer.');
    if (!allowedModules(req.coreActor.farm?.business_type).includes(value)) fail(403, 'This business does not have that module.');
    return value;
  };
  /** A flock (broiler) or batch (layer) of this business, with its farm. */
  async function groupOf(c, farmId, type, value, { mustBeOpen = false } = {}) {
    const key = id(value, type === 'flock' ? 'flock' : 'batch');
    const row = (await c.query(type === 'flock'
      ? 'SELECT flock_id AS id,flock_name AS name,start_date,end_date,status,unit_id FROM flocks WHERE farm_id=$1 AND flock_id=$2'
      : `SELECT batch_id AS id,batch_name AS name,start_date,end_date,status,unit_id,initial_birds,breed
          FROM batches WHERE farm_id=$1 AND batch_id=$2`, [farmId, key])).rows[0];
    if (!row) fail(404, type === 'flock' ? 'Flock not found.' : 'Batch not found.');
    if (mustBeOpen && row.status !== 'active') fail(409, `This ${type} is closed. Open it again to record work.`);
    return row;
  }
  const target = (req, source) => {
    const hasFlock = source.flockId !== undefined && source.flockId !== null && source.flockId !== '';
    const hasBatch = source.batchId !== undefined && source.batchId !== null && source.batchId !== '';
    if (hasFlock === hasBatch) fail(400, 'Choose a flock or a batch.');
    const type = hasFlock ? 'flock' : 'batch';
    moduleOf(req, hasFlock ? 'broiler' : 'layer');
    return { type, value: hasFlock ? source.flockId : source.batchId, column: type + '_id' };
  };

  // ── Farms ────────────────────────────────────────────────
  app.get('/api/company/farm/overview', scope, req => {
    need(req, 'farm.view');
    const module = moduleOf(req, req.query.module);
    return read(req, async (c, a) => {
      const farms = (await c.query(`SELECT unit_id AS "unitId",unit_name AS name,COALESCE(location,'') AS location,
          COALESCE(notes,'') AS notes,status FROM farm_units WHERE farm_id=$1 AND module_type=$2 ORDER BY lower(unit_name),unit_id`,
      [a.farmId, module])).rows;
      const groups = (await c.query(module === 'broiler'
        ? `SELECT f.flock_id AS id,f.flock_name AS name,f.unit_id AS "unitId",f.start_date AS "startDate",f.end_date AS "endDate",f.status
            FROM flocks f JOIN farm_units u ON u.farm_id=f.farm_id AND u.unit_id=f.unit_id
            WHERE f.farm_id=$1 AND u.module_type='broiler' ORDER BY f.flock_id DESC`
        : `SELECT batch_id AS id,batch_name AS name,unit_id AS "unitId",start_date AS "startDate",end_date AS "endDate",status,
            initial_birds AS "initialBirds",COALESCE(breed,'') AS breed FROM batches WHERE farm_id=$1 ORDER BY batch_id DESC`,
      [a.farmId])).rows;
      return { farms, groups };
    });
  });

  const farmInput = b => ({ name: text(b.name, { max: 120, required: true, label: 'farm name' }),
    location: text(b.location, { max: 200, label: 'location' }), notes: text(b.notes, { max: 500, label: 'notes' }) });
  const uniqueFarm = async (c, farmId, module, name, except = 0) => {
    if ((await c.query(`SELECT 1 FROM farm_units WHERE farm_id=$1 AND module_type=$2 AND lower(btrim(unit_name))=lower($3) AND unit_id<>$4`,
      [farmId, module, name, except])).rowCount) fail(409, 'A farm with this name already exists.');
  };
  app.post('/api/company/farm/farms', scope, req => {
    const b = fields(req.body, ['module', 'name', 'location', 'notes']), module = moduleOf(req, b.module), v = farmInput(b);
    return write(req, ['farm.manage'], async (c, a) => {
      await uniqueFarm(c, a.farmId, module, v.name);
      const unitId = (await c.query(`INSERT INTO farm_units(farm_id,module_type,unit_name,location,notes)
        VALUES($1,$2,$3,$4,$5) RETURNING unit_id`, [a.farmId, module, v.name, v.location, v.notes])).rows[0].unit_id;
      await history(c, a, 'farm.created', unitId, { module, ...v });
      return { unitId };
    });
  });
  app.put('/api/company/farm/farms/:id', scope, req => {
    const b = fields(req.body, ['name', 'location', 'notes', 'status']), key = id(req.params.id, 'farm'), v = farmInput(b);
    if (!['active', 'inactive'].includes(b.status)) fail(400, 'Choose a valid status.');
    return write(req, ['farm.manage'], async (c, a) => {
      const old = (await c.query('SELECT module_type,unit_name,status FROM farm_units WHERE farm_id=$1 AND unit_id=$2', [a.farmId, key])).rows[0];
      if (!old) fail(404, 'Farm not found.');
      moduleOf(req, old.module_type);
      await uniqueFarm(c, a.farmId, old.module_type, v.name, key);
      await c.query('UPDATE farm_units SET unit_name=$3,location=$4,notes=$5,status=$6 WHERE farm_id=$1 AND unit_id=$2',
        [a.farmId, key, v.name, v.location, v.notes, b.status]);
      await history(c, a, 'farm.updated', key, { before: { name: old.unit_name, status: old.status }, after: { ...v, status: b.status } });
      return { unitId: key };
    });
  });

  // ── Flocks and batches ───────────────────────────────────
  // They are closed, never deleted: their money, stock and health records stay.
  function groupInput(b, type) {
    const v = { name: text(b.name, { max: 120, required: true, label: type + ' name' }), startDate: pastDate(b.startDate),
      endDate: b.endDate ? pastDate(b.endDate) : null };
    if (v.endDate && v.endDate < v.startDate) fail(400, 'The end date is before the start date.');
    if (type === 'batch') {
      v.initialBirds = whole(b.initialBirds, 'the number of birds');
      v.breed = text(b.breed, { max: 80, label: 'breed' });
    }
    return v;
  }
  async function farmFor(c, farmId, unitId, module) {
    const row = (await c.query('SELECT module_type,status FROM farm_units WHERE farm_id=$1 AND unit_id=$2', [farmId, unitId])).rows[0];
    if (!row || row.module_type !== module) fail(404, 'Farm not found.');
    if (row.status !== 'active') fail(409, 'This farm is not active.');
  }
  for (const [type, module, path] of [['flock', 'broiler', 'flocks'], ['batch', 'layer', 'batches']]) {
    const table = type === 'flock' ? 'flocks' : 'batches';
    const extra = type === 'batch' ? ['initialBirds', 'breed'] : [];
    const uniqueName = async (c, farmId, unitId, name, except = 0) => {
      if ((await c.query(`SELECT 1 FROM ${table} WHERE farm_id=$1 AND unit_id=$2 AND lower(btrim(${type}_name))=lower($3) AND ${type}_id<>$4`,
        [farmId, unitId, name, except])).rowCount) fail(409, `This farm already has a ${type} with that name.`);
    };
    app.post(`/api/company/farm/${path}`, scope, req => {
      moduleOf(req, module);
      const b = fields(req.body, ['unitId', 'name', 'startDate', ...extra]), unitId = id(b.unitId, 'farm'), v = groupInput(b, type);
      return write(req, ['farm.manage'], async (c, a) => {
        await farmFor(c, a.farmId, unitId, module);
        await uniqueName(c, a.farmId, unitId, v.name);
        const result = type === 'flock'
          ? await c.query('INSERT INTO flocks(farm_id,unit_id,flock_name,start_date) VALUES($1,$2,$3,$4) RETURNING flock_id AS id',
            [a.farmId, unitId, v.name, v.startDate])
          : await c.query(`INSERT INTO batches(farm_id,unit_id,batch_name,start_date,initial_birds,breed)
              VALUES($1,$2,$3,$4,$5,$6) RETURNING batch_id AS id`, [a.farmId, unitId, v.name, v.startDate, v.initialBirds, v.breed]);
        await history(c, a, type + '.created', result.rows[0].id, { unitId, ...v });
        return { id: result.rows[0].id };
      });
    });
    app.put(`/api/company/farm/${path}/:id`, scope, req => {
      moduleOf(req, module);
      const b = fields(req.body, ['name', 'startDate', 'endDate', 'status', ...extra]), v = groupInput(b, type);
      if (!['active', 'closed'].includes(b.status)) fail(400, 'Choose open or closed.');
      return write(req, ['farm.manage'], async (c, a) => {
        const old = await groupOf(c, a.farmId, type, req.params.id);
        await uniqueName(c, a.farmId, old.unit_id, v.name, old.id);
        // Nothing already recorded may end up before the new start date.
        const early = await c.query(`SELECT 1 FROM core_documents WHERE farm_id=$1 AND ${type}_id=$2 AND voided_at IS NULL AND business_date<$3
          UNION ALL SELECT 1 FROM core_health_days WHERE farm_id=$1 AND ${type}_id=$2 AND is_removed=0 AND business_date<$3 LIMIT 1`,
        [a.farmId, old.id, v.startDate]);
        if (early.rowCount) fail(409, 'There are entries before that start date.');
        const end = b.status === 'closed' ? v.endDate ?? businessToday() : null;
        if (type === 'flock') {
          await c.query('UPDATE flocks SET flock_name=$3,start_date=$4,end_date=$5,status=$6 WHERE farm_id=$1 AND flock_id=$2',
            [a.farmId, old.id, v.name, v.startDate, end, b.status]);
        } else {
          const sold = (await c.query(`SELECT COALESCE(SUM(s.hens),0)::bigint AS n FROM core_sale_lines s
            JOIN core_documents d ON d.farm_id=s.farm_id AND d.doc_id=s.doc_id AND d.voided_at IS NULL
            WHERE d.farm_id=$1 AND d.batch_id=$2 AND s.item='hen'`, [a.farmId, old.id])).rows[0].n;
          if (v.initialBirds < sold) fail(409, `${sold} hens from this batch are already sold.`);
          await c.query(`UPDATE batches SET batch_name=$3,start_date=$4,end_date=$5,status=$6,initial_birds=$7,breed=$8
            WHERE farm_id=$1 AND batch_id=$2`, [a.farmId, old.id, v.name, v.startDate, end, b.status, v.initialBirds, v.breed]);
          await checkBatchBirds(c, a.farmId, old.id);
        }
        await history(c, a, type + '.updated', old.id, { before: old, after: { ...v, status: b.status, endDate: end } });
        return { id: old.id };
      });
    });
  }

  // ── Daily health sheet ───────────────────────────────────
  const sheetRows = async (c, farmId, column, key) => (await c.query(`SELECT health_day_id AS "healthDayId",day_number AS day,
      business_date AS date,total_birds AS "totalBirds",mortality,feed_bags_milli AS "feedBagsMilli",
      avg_weight_milli AS "avgWeightMilli",fcr_manual_milli AS "fcrManualMilli",notes,version
    FROM core_health_days WHERE farm_id=$1 AND ${column}=$2 AND is_removed=0 ORDER BY day_number`, [farmId, key])).rows;
  /** Eggs collected per day of a batch, for feed per dozen. */
  const eggsByDate = async (c, farmId, batchId) => (await c.query(`SELECT d.business_date AS date,SUM(m.eggs)::bigint AS eggs
      FROM core_egg_moves m JOIN core_documents d ON d.farm_id=m.farm_id AND d.doc_id=m.doc_id AND d.voided_at IS NULL
      WHERE m.farm_id=$1 AND m.batch_id=$2 AND d.kind='egg_collection' GROUP BY d.business_date ORDER BY d.business_date`,
  [farmId, batchId])).rows;

  app.get('/api/company/farm/health', scope, req => {
    need(req, 'farm.view');
    const t = target(req, req.query);
    return read(req, async (c, a) => {
      const group = await groupOf(c, a.farmId, t.type, t.value);
      const rows = await sheetRows(c, a.farmId, t.column, group.id);
      const eggs = t.type === 'batch' ? await eggsByDate(c, a.farmId, group.id) : [];
      const shown = rows.map(row => t.type === 'flock'
        ? { ...row, left: row.totalBirds - row.mortality, fcr: shownFcr(row, rows), autoFcr: autoFcr(row, rows) }
        : { ...row, left: row.totalBirds - row.mortality,
          feedPerDozen: row.date ? feedPerDozen(feedThroughDay(rows, row.day),
            eggs.filter(e => e.date <= row.date).reduce((n, e) => n + e.eggs, 0)) : null });
      return { rows: shown, totals: { ...sheetTotals(rows), ...(t.type === 'flock' ? { fcr: latestFcr(rows) } : {}) } };
    });
  });

  function dayInput(b, type) {
    const v = {
      day: whole(b.day, 'the day', 2000), date: b.date ? pastDate(b.date) : null,
      totalBirds: whole(b.totalBirds, 'the total birds'), mortality: whole(b.mortality ?? 0, 'the deaths'),
      feed: optionalQuantity(b.feedBags, 'feed in bags', 1_000_000_000),
      weight: optionalQuantity(b.avgWeight, 'average weight in grams', 100_000_000),
      fcr: b.fcrManual === undefined || b.fcrManual === null || b.fcrManual === '' ? null
        : optionalQuantity(b.fcrManual, 'FCR', 1_000_000_000),
      notes: text(b.notes, { max: 500, label: 'notes' }),
    };
    if (v.day < 1) fail(400, 'The day starts at 1.');
    if (v.mortality > v.totalBirds) fail(400, 'Deaths cannot be more than the birds.');
    if (type === 'batch' && v.fcr !== null) fail(400, 'Layers have no FCR.');
    if (type === 'batch' && !v.date) fail(400, 'Enter the date.');
    return v;
  }
  const DAY_FIELDS = ['day', 'date', 'totalBirds', 'mortality', 'feedBags', 'avgWeight', 'fcrManual', 'notes'];
  /** Deaths and hens already sold can never exceed the birds placed in a batch. */
  async function checkBatchBirds(c, farmId, batchId) {
    const left = (await c.query(`SELECT (b.initial_birds
        - COALESCE((SELECT SUM(o.hens_sold) FROM core_group_openings o WHERE o.farm_id=b.farm_id AND o.batch_id=b.batch_id AND o.voided_at IS NULL),0)
        - COALESCE((SELECT SUM(h.mortality) FROM core_health_days h WHERE h.farm_id=b.farm_id AND h.batch_id=b.batch_id AND h.is_removed=0),0)
        - COALESCE((SELECT SUM(s.hens) FROM core_sale_lines s JOIN core_documents d ON d.farm_id=s.farm_id AND d.doc_id=s.doc_id AND d.voided_at IS NULL
            WHERE d.farm_id=b.farm_id AND d.batch_id=b.batch_id AND s.item='hen'),0))::bigint AS n
      FROM batches b WHERE b.farm_id=$1 AND b.batch_id=$2`, [farmId, batchId])).rows[0].n;
    if (left < 0) fail(409, 'Deaths and hens sold would be more than the birds placed in this batch.');
  }
  async function dayChecks(c, farmId, t, group, v, except = 0) {
    if (v.date && v.date < group.start_date) fail(400, `The date is before this ${t.type} started.`);
    if ((await c.query(`SELECT 1 FROM core_health_days WHERE farm_id=$1 AND ${t.column}=$2 AND day_number=$3 AND is_removed=0 AND health_day_id<>$4`,
      [farmId, group.id, v.day, except])).rowCount) fail(409, `Day ${v.day} is already entered. Edit that row.`);
  }

  app.post('/api/company/farm/health', scope, req => {
    const b = fields(req.body, ['flockId', 'batchId', ...DAY_FIELDS]), t = target(req, b), v = dayInput(b, t.type);
    return write(req, ['farm.record'], async (c, a) => {
      const group = await groupOf(c, a.farmId, t.type, t.value, { mustBeOpen: true });
      await dayChecks(c, a.farmId, t, group, v);
      const healthDayId = (await c.query(`INSERT INTO core_health_days(farm_id,${t.column},day_number,business_date,total_birds,mortality,
          feed_bags_milli,avg_weight_milli,fcr_manual_milli,notes,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING health_day_id`,
      [a.farmId, group.id, v.day, v.date, v.totalBirds, v.mortality, v.feed, v.weight, v.fcr, v.notes, a.userId])).rows[0].health_day_id;
      if (t.type === 'batch') await checkBatchBirds(c, a.farmId, group.id);
      await history(c, a, 'health.created', healthDayId, { [t.column]: group.id, ...v });
      return { healthDayId };
    });
  });
  app.put('/api/company/farm/health/:id', scope, req => {
    const b = fields(req.body, [...DAY_FIELDS, 'version', 'remove']), key = id(req.params.id, 'day');
    if (b.remove !== undefined && typeof b.remove !== 'boolean') fail(400, 'Invalid request fields.');
    return write(req, ['farm.record'], async (c, a) => {
      const old = (await c.query('SELECT * FROM core_health_days WHERE farm_id=$1 AND health_day_id=$2 AND is_removed=0', [a.farmId, key])).rows[0];
      if (!old) fail(404, 'Day not found.');
      const t = target(req, { flockId: old.flock_id, batchId: old.batch_id });
      const group = await groupOf(c, a.farmId, t.type, t.value, { mustBeOpen: true });
      if (old.version !== id(b.version, 'version')) fail(409, 'This row changed. Reload before saving.');
      if (b.remove) {
        await c.query('UPDATE core_health_days SET is_removed=1,version=version+1 WHERE farm_id=$1 AND health_day_id=$2', [a.farmId, key]);
      } else {
        const v = dayInput(b, t.type);
        await dayChecks(c, a.farmId, t, group, v, key);
        await c.query(`UPDATE core_health_days SET day_number=$3,business_date=$4,total_birds=$5,mortality=$6,feed_bags_milli=$7,
          avg_weight_milli=$8,fcr_manual_milli=$9,notes=$10,version=version+1 WHERE farm_id=$1 AND health_day_id=$2`,
        [a.farmId, key, v.day, v.date, v.totalBirds, v.mortality, v.feed, v.weight, v.fcr, v.notes]);
      }
      if (t.type === 'batch') await checkBatchBirds(c, a.farmId, group.id);
      await history(c, a, b.remove ? 'health.removed' : 'health.updated', key, { before: old });
      return { healthDayId: key };
    });
  });

  // ── Received (from Distribution) and used ────────────────
  /** Quantities issued less returned, per product. Never a cost. */
  const received = async (c, farmId, column, key, categories) => (await c.query(`SELECT p.product_id AS "productId",p.name,p.category,
      p.base_unit AS "baseUnit",(-SUM(m.quantity_milli))::bigint AS "quantityMilli"
    FROM core_stock_moves m JOIN core_documents d ON d.farm_id=m.farm_id AND d.doc_id=m.doc_id AND d.voided_at IS NULL
    JOIN core_stock_lines s ON s.farm_id=m.farm_id AND s.line_id=m.line_id
    JOIN core_products p ON p.farm_id=s.farm_id AND p.product_id=s.product_id
    WHERE m.farm_id=$1 AND d.kind IN ('farm_issue','farm_return') AND d.${column}=$2 AND p.category=ANY($3)
    GROUP BY p.product_id,p.farm_id ORDER BY lower(p.name)`, [farmId, key, categories])).rows;
  const deliveries = async (c, farmId, column, key, category) => (await c.query(`SELECT d.business_date AS date,d.kind,p.name,
      s.entered_quantity AS quantity,s.unit_name AS unit
    FROM core_documents d JOIN core_stock_lines s ON s.farm_id=d.farm_id AND s.doc_id=d.doc_id
    JOIN core_products p ON p.farm_id=s.farm_id AND p.product_id=s.product_id
    WHERE d.farm_id=$1 AND d.voided_at IS NULL AND d.kind IN ('farm_issue','farm_return') AND d.${column}=$2 AND p.category=$3
    ORDER BY d.business_date DESC,d.doc_id DESC,s.line_no LIMIT 500`, [farmId, key, category])).rows;
  const used = async (c, farmId, column, key, category = null) => (await c.query(`SELECT record_id AS "recordId",category,
      business_date AS date,item,quantity_milli AS "quantityMilli",unit,notes FROM core_farm_records
    WHERE farm_id=$1 AND ${column}=$2 AND is_removed=0 AND ($3::text IS NULL OR category=$3)
    ORDER BY business_date DESC,record_id DESC LIMIT 500`, [farmId, key, category])).rows;

  app.get('/api/company/farm/supplies', scope, req => {
    need(req, 'farm.view');
    const t = target(req, req.query), category = req.query.category;
    if (!['feed', 'medicine', 'vaccine', 'chicks'].includes(category)) fail(400, 'Choose what to show.');
    return read(req, async (c, a) => {
      const group = await groupOf(c, a.farmId, t.type, t.value);
      const sheet = category === 'feed' ? await sheetRows(c, a.farmId, t.column, group.id) : [];
      return {
        received: await received(c, a.farmId, t.column, group.id, [category]),
        deliveries: await deliveries(c, a.farmId, t.column, group.id, category),
        used: await used(c, a.farmId, t.column, group.id, category),
        // Feed used is the daily health sheet, so it is typed only once.
        feedUsedBagsMilli: category === 'feed' ? sheetTotals(sheet).feedBagsMilli : null,
      };
    });
  });
  app.post('/api/company/farm/records', scope, req => {
    const b = fields(req.body, ['flockId', 'batchId', 'category', 'date', 'item', 'quantity', 'unit', 'notes', 'requestId']);
    const t = target(req, b);
    if (!['medicine', 'vaccine'].includes(b.category)) fail(400, 'Choose medicine or vaccine.');
    const v = { category: b.category, date: pastDate(b.date), item: text(b.item, { max: 120, required: true, label: 'name' }),
      quantity: thousandths(b.quantity), unit: text(b.unit, { max: 20, required: true, label: 'unit' }),
      notes: text(b.notes, { max: 500, label: 'notes' }) };
    const save = requestId(b.requestId);
    return write(req, ['farm.record'], async (c, a) => {
      const group = await groupOf(c, a.farmId, t.type, t.value, { mustBeOpen: true });
      const old = (await c.query(`SELECT record_id,${t.column} AS target,category,business_date,item,quantity_milli,unit,notes
        FROM core_farm_records WHERE farm_id=$1 AND request_id=$2`, [a.farmId, save])).rows[0];
      if (old) {
        const same = old.target === group.id && old.category === v.category && old.business_date === v.date && old.item === v.item &&
          old.quantity_milli === v.quantity && old.unit === v.unit && old.notes === v.notes;
        if (!same) fail(409, 'This save identifier was already used for something else. Reload and check.');
        return { recordId: old.record_id, replayed: true };
      }
      if (v.date < group.start_date) fail(400, `The date is before this ${t.type} started.`);
      const recordId = (await c.query(`INSERT INTO core_farm_records(farm_id,${t.column},category,business_date,item,quantity_milli,unit,
          notes,request_id,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING record_id`,
      [a.farmId, group.id, v.category, v.date, v.item, v.quantity, v.unit, v.notes, save, a.userId])).rows[0].record_id;
      await history(c, a, 'record.created', recordId, { [t.column]: group.id, ...v });
      return { recordId, replayed: false };
    });
  });
  app.post('/api/company/farm/records/:id/remove', scope, req => {
    const key = id(req.params.id, 'record');
    const reason = text(fields(req.body, ['reason']).reason, { max: 500, required: true, label: 'reason' });
    return write(req, ['farm.record'], async (c, a) => {
      const old = (await c.query('SELECT * FROM core_farm_records WHERE farm_id=$1 AND record_id=$2 AND is_removed=0', [a.farmId, key])).rows[0];
      if (!old) fail(404, 'Record not found.');
      target(req, { flockId: old.flock_id, batchId: old.batch_id });
      await c.query('UPDATE core_farm_records SET is_removed=1 WHERE farm_id=$1 AND record_id=$2', [a.farmId, key]);
      await history(c, a, 'record.removed', key, { before: old }, reason);
      return { recordId: key };
    });
  });

  // ── View-only farm reports. Work and quantities, never money ─
  async function summary(c, farmId, type, group) {
    const column = type + '_id';
    const sheet = await sheetRows(c, farmId, column, group.id);
    const totals = sheetTotals(sheet);
    const sold = (await c.query(`SELECT COALESCE(SUM(s.net_weight) FILTER (WHERE s.item='bird'),0)::bigint AS "birdWeightMilli",
        COALESCE(SUM(s.hens) FILTER (WHERE s.item='hen'),0)::bigint AS hens
      FROM core_sale_lines s JOIN core_documents d ON d.farm_id=s.farm_id AND d.doc_id=s.doc_id AND d.voided_at IS NULL
      WHERE d.farm_id=$1 AND d.${column}=$2`, [farmId, group.id])).rows[0];
    const result = {
      id: group.id, name: group.name, startDate: group.start_date, endDate: group.end_date, status: group.status, ...totals,
      received: await received(c, farmId, column, group.id, ['feed', 'medicine', 'vaccine', 'chicks', 'other']),
      used: await used(c, farmId, column, group.id),
    };
    if (type === 'flock') return { ...result, fcr: latestFcr(sheet), birdWeightSoldMilli: sold.birdWeightMilli };
    const before = (await c.query(`SELECT COALESCE(SUM(hens_sold),0)::bigint AS n FROM core_group_openings
      WHERE farm_id=$1 AND batch_id=$2 AND voided_at IS NULL`, [farmId, group.id])).rows[0].n;
    const hensSold = sold.hens + before;
    const eggs = (await c.query(`SELECT m.grade,SUM(m.eggs)::bigint AS eggs FROM core_egg_moves m
      JOIN core_documents d ON d.farm_id=m.farm_id AND d.doc_id=m.doc_id AND d.voided_at IS NULL
      WHERE m.farm_id=$1 AND m.batch_id=$2 AND d.kind='egg_collection' GROUP BY m.grade`, [farmId, group.id])).rows;
    const collected = eggs.reduce((sum, e) => sum + e.eggs, 0);
    return { ...result, initialBirds: group.initial_birds, hensSold,
      hensLeft: group.initial_birds - totals.deaths - hensSold,
      eggs: Object.fromEntries(eggs.map(e => [e.grade, e.eggs])), eggsCollected: collected,
      feedPerDozen: feedPerDozen(totals.feedBagsMilli, collected) };
  }
  app.get('/api/company/farm/report', scope, req => {
    need(req, 'farm.view');
    const t = target(req, req.query);
    return read(req, async (c, a) => ({ report: await summary(c, a.farmId, t.type, await groupOf(c, a.farmId, t.type, t.value)) }));
  });
  /** Every flock or batch of one farm, side by side. */
  app.get('/api/company/farm/farm-report', scope, req => {
    need(req, 'farm.view');
    const unitId = id(req.query.unitId, 'farm');
    return read(req, async (c, a) => {
      const farm = (await c.query('SELECT unit_name AS name,module_type FROM farm_units WHERE farm_id=$1 AND unit_id=$2', [a.farmId, unitId])).rows[0];
      if (!farm) fail(404, 'Farm not found.');
      const module = moduleOf(req, farm.module_type), type = module === 'broiler' ? 'flock' : 'batch';
      const ids = (await c.query(`SELECT ${type}_id AS id FROM ${type === 'flock' ? 'flocks' : 'batches'}
        WHERE farm_id=$1 AND unit_id=$2 ORDER BY ${type}_id LIMIT 101`, [a.farmId, unitId])).rows;
      if (ids.length > 100) fail(413, 'This farm has too many flocks for one report. Open them one at a time.');
      const groups = [];
      for (const row of ids) {
        const report = await summary(c, a.farmId, type, await groupOf(c, a.farmId, type, row.id));
        delete report.received; delete report.used;
        groups.push(report);
      }
      return { farm: farm.name, module, groups };
    });
  });

  app.get('/api/company/farm/modules', scope, req => {
    needAny(req, 'farm.view', 'farm.record', 'farm.manage', 'eggs.collect');
    return { success: true, modules: allowedModules(req.coreActor.farm?.business_type) };
  });
}

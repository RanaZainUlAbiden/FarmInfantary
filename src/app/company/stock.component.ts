import { Component, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CompanyScreen } from './company-screen';
import { MessagesComponent } from './messages.component';
import { EGG_GRADES, toPaisa, toPaisaRate, linePreview } from './company-api';
import { printDocument } from './company-print';

const VIEWS = [
  { key: 'onhand', label: 'Inventory', needs: ['stock.view'] },
  { key: 'purchase', label: 'Purchase', needs: ['stock.purchase', 'stock.opening'] },
  { key: 'issue', label: 'Issue to Farm', needs: ['stock.issue'] },
  { key: 'returns', label: 'Returns', needs: ['stock.view'] },
  { key: 'eggs', label: 'Egg Stock', needs: ['eggs.collect', 'stock.view'] },
  { key: 'products', label: 'Products', needs: ['stock.manage'] },
  { key: 'entries', label: 'Entries', needs: ['stock.view'] },
];
const CATEGORIES = ['feed', 'medicine', 'vaccine', 'chicks', 'other'];

@Component({
  selector: 'co-stock',
  standalone: true,
  imports: [FormsModule, MessagesComponent],
  template: `
    <div class="co-sub">
      @for (v of views; track v.key) { <button type="button" [class.on]="view === v.key" (click)="choose(v.key)">{{ v.label }}</button> }
    </div>
    <co-messages [screen]="this" (confirm)="confirmVoid(reload)" />

    @switch (view) {
      @case ('onhand') {
        <section class="co-card"><div class="co-scroll"><table>
          <tr><th>Product</th><th class="num">In stock</th><th>Lots</th>@if (can('costs.view')) { <th class="num">Cost</th> }</tr>
          @for (s of stock; track s.productId) {
            <tr><td>{{ s.name }}</td><td class="num">{{ onHandText(s) }}</td>
              <td>@for (l of s.lots; track l.lotId) {
                <div>{{ milli(l.quantityMilli) }} {{ s.baseUnit }} · {{ l.receivedDate }}{{ l.batchCode ? ' · ' + l.batchCode : '' }}{{ l.expiryDate ? ' · expires ' + l.expiryDate : '' }}</div>
              }</td>
              @if (can('costs.view')) { <td class="num">{{ rupees(s.costPaisa) }}</td> }</tr>
          } @empty { <tr><td colspan="4">No products yet. Add them under Products.</td></tr> }
        </table></div></section>
      }

      @case ('purchase') {
        <section class="co-card">
          <div class="co-grid">
            <label>Type of entry
              <select [(ngModel)]="form.kind" name="buyKind" (ngModelChange)="resetPurchase($event)">
                @if (can('stock.purchase')) { <option value="purchase">Purchase</option> }
                @if (can('stock.opening')) { <option value="opening_stock">Opening stock</option> }
              </select></label>
            <label>Date<input type="date" [(ngModel)]="form.date" name="buyDate" [max]="today"></label>
            @if (form.kind === 'purchase') {
              <label>Supplier
                <select [(ngModel)]="form.accountId" name="supplier"><option [ngValue]="null">Select supplier</option>
                  @for (a of accountsOf('supplier'); track a.accountId) { <option [ngValue]="a.accountId">{{ a.name }}</option> }
                </select></label>
            }
            <label>Note<input [(ngModel)]="form.note" name="buyNote" maxlength="500"></label>
          </div>
          @for (line of form.lines; track line; let i = $index) {
            <div class="co-line">
              <label class="co-wide">Product
                <select [(ngModel)]="line.productId" [name]="'p' + i" (ngModelChange)="pickProduct(line)">
                  <option [ngValue]="null">Select product</option>
                  @for (p of lookups.products; track p.productId) { <option [ngValue]="p.productId">{{ p.name }}</option> }
                </select></label>
              <label>Quantity<input [(ngModel)]="line.quantity" [name]="'q' + i" inputmode="decimal"></label>
              <label>Unit<select [(ngModel)]="line.unit" [name]="'u' + i">
                @for (u of unitsOf(line.productId); track u.name) { <option [value]="u.name">{{ u.name }}</option> }
              </select></label>
              <label>Cost rate per unit (Rs.)<input [(ngModel)]="line.rate" [name]="'r' + i" inputmode="decimal" [disabled]="line.free"></label>
              <label class="co-check"><input type="checkbox" [(ngModel)]="line.free" [name]="'f' + i">Free goods</label>
              <label>Batch number<input [(ngModel)]="line.batchCode" [name]="'b' + i" maxlength="60"></label>
              <label>Expiry date<input type="date" [(ngModel)]="line.expiryDate" [name]="'e' + i"></label>
              <div><span class="co-total">{{ rupees(preview(line)) }}</span>
                @if (form.lines.length > 1) { <button type="button" (click)="form.lines.splice(i, 1)">Remove row</button> }</div>
            </div>
          }
          <div class="co-row"><button type="button" (click)="form.lines.push(newLine())">Add row</button>
            <span class="co-total"><span>Total</span> {{ rupees(total()) }}</span></div>
          @if (form.kind === 'purchase' && can('money.pay')) {
            <h3>Paid now (optional)</h3>
            <div class="co-grid">
              <label>Amount in rupees<input [(ngModel)]="form.paid" name="paid" inputmode="decimal"></label>
              <label>Paid from<select [(ngModel)]="form.paidFrom" name="paidFrom"><option value="">Select</option><option value="cash">Cash</option>
                @for (b of lookups.bankAccounts; track b.bankAccountId) { <option [value]="'bank:' + b.bankAccountId">{{ b.name }}</option> }
              </select></label>
            </div>
          }
          <div class="co-row"><button type="button" class="co-primary" [disabled]="busy" (click)="savePurchase()">Save entry</button></div>
        </section>
      }

      @case ('issue') {
        <section class="co-card">
          <p class="co-note">Issuing stock is not a sale. It lowers stock and adds to the cost of the flock or batch. No bill or payment is made.</p>
          <div class="co-grid">
            <label>Date<input type="date" [(ngModel)]="form.date" name="issueDate" [max]="today"></label>
            <label>Farm<select [(ngModel)]="form.unitId" name="issueFarm" (ngModelChange)="form.group = ''"><option [ngValue]="null">Select farm</option>
              @for (u of lookups.farms; track u.unitId) { <option [ngValue]="u.unitId">{{ u.name }}</option> }</select></label>
            <label>Flock or batch<select [(ngModel)]="form.group" name="issueGroup"><option value="">Select</option>
              @for (f of flocksOf(form.unitId); track f.flockId) { <option [value]="'flock:' + f.flockId">{{ f.name }}</option> }
              @for (b of batchesOf(form.unitId); track b.batchId) { <option [value]="'batch:' + b.batchId">{{ b.name }}</option> }</select></label>
            <label>Note<input [(ngModel)]="form.note" name="issueNote" maxlength="500"></label>
          </div>
          @for (line of form.lines; track line; let i = $index) {
            <div class="co-line">
              <label class="co-wide">Product<select [(ngModel)]="line.productId" [name]="'ip' + i" (ngModelChange)="pickProduct(line)">
                <option [ngValue]="null">Select product</option>
                @for (p of lookups.products; track p.productId) { <option [ngValue]="p.productId">{{ p.name }}</option> }</select></label>
              <label>Quantity<input [(ngModel)]="line.quantity" [name]="'iq' + i" inputmode="decimal"></label>
              <label>Unit<select [(ngModel)]="line.unit" [name]="'iu' + i">
                @for (u of unitsOf(line.productId); track u.name) { <option [value]="u.name">{{ u.name }}</option> }</select></label>
              @if (form.lines.length > 1) { <button type="button" (click)="form.lines.splice(i, 1)">Remove row</button> }
            </div>
          }
          <div class="co-row"><button type="button" (click)="form.lines.push(newLine())">Add row</button>
            <button type="button" class="co-primary" [disabled]="busy" (click)="saveIssue()">Save entry</button></div>
        </section>
      }

      @case ('returns') {
        <section class="co-card">
          <div class="co-grid">
            <label>Type of return<select [(ngModel)]="form.kind" name="returnKind" (ngModelChange)="resetReturn($event)">
              @if (can('stock.issue')) { <option value="farm_return">Return from farm</option> }
              @if (can('stock.purchase')) { <option value="purchase_return">Purchase return to supplier</option> }
            </select></label>
            <label>Original entry<select [(ngModel)]="form.sourceDocId" name="source" (ngModelChange)="loadSource($event)">
              <option [ngValue]="null">Select</option>
              @for (d of sources(); track d.docId) { <option [ngValue]="d.docId">{{ d.date }} {{ docName(d) }} {{ tagText(d) }}</option> }
            </select></label>
            <label>Date<input type="date" [(ngModel)]="form.date" name="returnDate" [max]="today"></label>
            <label>Note<input [(ngModel)]="form.note" name="returnNote" maxlength="500"></label>
          </div>
          @if (form.sourceDocId && source) {
            @for (line of form.lines; track line.sourceLineId; let i = $index) {
              <div class="co-line">
                <div class="co-wide"><strong>{{ line.product }}</strong><div class="co-note"><span>Originally</span> {{ line.original }}</div></div>
                <label>Quantity coming back<input [(ngModel)]="line.quantity" [name]="'rq' + i" inputmode="decimal"></label>
                <label>Unit<select [(ngModel)]="line.unit" [name]="'ru' + i">
                  @for (u of line.units; track u) { <option [value]="u">{{ u }}</option> }</select></label>
              </div>
            }
            <p class="co-note">Goods go back at the same cost they came in or went out at. Leave a line empty if nothing of it came back.</p>
            <div class="co-row"><button type="button" class="co-primary" [disabled]="busy" (click)="saveReturn()">Save entry</button></div>
          }
        </section>
      }

      @case ('eggs') {
        @if (can('eggs.collect') || can('stock.opening')) {
          <section class="co-card">
            <h2>Egg Collection</h2>
            <div class="co-grid">
              <label>Type of entry<select [(ngModel)]="form.kind" name="eggKind">
                @if (can('eggs.collect')) { <option value="egg_collection">Egg collection</option> }
                @if (can('stock.opening')) { <option value="opening_eggs">Opening eggs</option> }</select></label>
              <label>Date<input type="date" [(ngModel)]="form.date" name="eggDate" [max]="today"></label>
              <label>Farm<select [(ngModel)]="form.unitId" name="eggFarm" (ngModelChange)="form.batchId = null"><option [ngValue]="null">Select farm</option>
                @for (u of lookups.farms; track u.unitId) { <option [ngValue]="u.unitId">{{ u.name }}</option> }</select></label>
              <label>Batch<select [(ngModel)]="form.batchId" name="eggBatch"><option [ngValue]="null">Select batch</option>
                @for (b of batchesOf(form.unitId); track b.batchId) { <option [ngValue]="b.batchId">{{ b.name }}</option> }</select></label>
              <label>Eggs per carton<input type="number" [(ngModel)]="form.perCarton" name="perCarton" min="30"></label>
            </div>
            @for (g of form.grades; track g.key) {
              <div class="co-line">
                <strong>{{ g.label }}</strong>
                <label>Cartons<input type="number" [(ngModel)]="g.cartons" [name]="g.key + 'c'" min="0"></label>
                <label>Trays<input type="number" [(ngModel)]="g.trays" [name]="g.key + 't'" min="0"></label>
                <label>Loose eggs<input type="number" [(ngModel)]="g.loose" [name]="g.key + 'l'" min="0"></label>
                <span class="co-total">{{ eggsOf(g) }} <span>eggs</span></span>
              </div>
            }
            <div class="co-row"><button type="button" class="co-primary" [disabled]="busy" (click)="saveEggs()">Save entry</button></div>
          </section>
        }
        @if (eggStock; as e) {
          <section class="co-card"><h2>Eggs in stock</h2>
            <div class="co-figures">@for (g of grades; track g.key) { <div class="co-figure"><span>{{ g.label }}</span><strong>{{ e.totals[g.key] }}</strong></div> }</div>
            <div class="co-scroll"><table><tr><th>Batch</th><th>Egg type</th><th class="num">Eggs</th></tr>
              @for (r of e.batches; track r.batchId + r.grade) { <tr><td>{{ r.batchName }}</td><td>{{ gradeLabel(r.grade) }}</td><td class="num">{{ r.eggs }}</td></tr> }
              @empty { <tr><td colspan="3">No eggs in stock.</td></tr> }
            </table></div>
            <p class="co-note">Egg cost is not calculated yet because the method has not been agreed. It is missing, not zero.</p>
          </section>
        }
      }

      @case ('products') {
        <section class="co-card">
          <h2>{{ product.productId ? 'Edit product' : 'New product' }}</h2>
          <div class="co-grid">
            <label>Product name<input [(ngModel)]="product.name" name="productName" maxlength="120"></label>
            <label>Category<select [(ngModel)]="product.category" name="category">
              @for (c of categories; track c) { <option [value]="c">{{ c }}</option> }</select></label>
            <label>Smallest unit (kg, g, piece)<input [(ngModel)]="product.baseUnit" name="baseUnit" maxlength="20" [disabled]="!!product.productId"></label>
            @if (product.productId) { <label class="co-check"><input type="checkbox" [(ngModel)]="product.active" name="productActive">Active</label> }
          </div>
          <h3>Other units, such as bag or pack</h3>
          @for (u of product.units; track u; let i = $index) {
            <div class="co-line">
              <label>Unit name<input [(ngModel)]="u.name" [name]="'un' + i" maxlength="20"></label>
              <label>Smallest units in it<input [(ngModel)]="u.size" [name]="'us' + i" inputmode="decimal"></label>
              <label>Selling price (Rs.)<input [(ngModel)]="u.price" [name]="'up' + i" inputmode="decimal"></label>
              <label class="co-check"><input type="radio" name="stockUnit" [checked]="u.stockUnit" (change)="stockUnit(u)">Stock counted in this</label>
              <button type="button" (click)="product.units.splice(i, 1)">Remove row</button>
            </div>
          }
          <p class="co-note">To set a loose price, add the smallest unit as a row with size 1 and its price.</p>
          <div class="co-row">
            <button type="button" (click)="product.units.push({ name: '', size: '', price: '', stockUnit: false })">Add unit</button>
            <button type="button" class="co-primary" [disabled]="busy" (click)="saveProduct()">Save product</button>
            @if (product.productId) { <button type="button" (click)="resetProduct()">Cancel</button> }
          </div>
        </section>
        <section class="co-card"><div class="co-scroll"><table><tr><th>Product</th><th>Category</th><th>Units</th><th></th></tr>
          @for (p of productList; track p.productId) {
            <tr><td>{{ p.name }}{{ p.active ? '' : ' (not in use)' }}</td><td>{{ p.category }}</td><td>{{ unitText(p) }}</td>
              <td><button type="button" (click)="editProduct(p)">Edit</button></td></tr>
          }
        </table></div></section>
      }

      @case ('entries') {
        @if (detail; as d) {
          <section class="co-card">
            <div class="co-row"><button type="button" (click)="detail = null">Back to the list</button>
              <button type="button" (click)="printEntry()">Print</button></div>
            <h2 style="margin-top:12px"><span>{{ kindName(d.document.kind) }}</span> {{ docName(d.document) }}</h2>
            <p class="co-note">{{ d.document.date }} {{ d.document.accountName }} {{ tagText(d.document) }} {{ d.document.note }}</p>
            <div class="co-scroll"><table><tr><th>Item</th><th class="num">Quantity</th>@if (can('costs.view')) { <th class="num">Value</th> }</tr>
              @for (l of d.lines; track l.lineId) { <tr><td>{{ l.product }}</td><td class="num">{{ l.quantity }} {{ l.unit }}</td>
                @if (can('costs.view')) { <td class="num">{{ rupees(l.amountPaisa) }}</td> }</tr> }
              @for (e of d.eggs; track e.grade) { <tr><td>{{ gradeLabel(e.grade) }}</td><td class="num">{{ e.eggs }}</td></tr> }
            </table></div>
          </section>
        } @else {
          <section class="co-card"><div class="co-scroll"><table>
            <tr><th>Date</th><th>Entry</th><th>Farm</th><th>Note</th>@if (can('costs.view')) { <th class="num">Value</th> }<th></th></tr>
            @for (d of entries; track d.docId) {
              <tr [class.void]="d.voided"><td>{{ d.date }}</td><td><span>{{ kindName(d.kind) }}</span> {{ docName(d) }}</td>
                <td>{{ tagText(d) }}</td><td>{{ d.note }}</td>
                @if (can('costs.view')) { <td class="num">{{ isEgg(d.kind) ? '—' : rupees(d.amountPaisa) }}</td> }
                <td><button type="button" (click)="showEntry(d)">View</button>
                  @if (!d.voided && can('stock.void') && !isSale(d.kind)) {
                    <button type="button" class="co-danger" (click)="askVoid('/stock/documents/' + d.docId + '/void', docName(d))">Void</button>
                  }</td></tr>
            } @empty { <tr><td colspan="6">No entries yet.</td></tr> }
          </table></div>
          @if (more) { <div class="co-row"><button type="button" (click)="older()">Show older</button></div> }</section>
        }
      }
    }
  `,
})
export class StockComponent extends CompanyScreen implements OnInit {
  views: typeof VIEWS = [];
  view = '';
  grades = EGG_GRADES;
  categories = CATEGORIES;
  stock: any[] = [];
  entries: any[] = [];
  more = false;
  eggStock: any = null;
  productList: any[] = [];
  product: any = {};
  form: any = {};
  source: any = null;
  detail: any = null;

  ngOnInit() {
    this.views = VIEWS.filter(v => this.can(...v.needs));
    return this.choose(this.views[0]?.key ?? 'onhand');
  }
  choose(view: string) {
    this.view = view; this.detail = null; this.voiding = null; this.source = null;
    if (view === 'purchase') this.resetPurchase(this.can('stock.purchase') ? 'purchase' : 'opening_stock');
    if (view === 'issue') this.form = { date: this.today, unitId: null, group: '', note: '', lines: [this.newLine()], requestId: this.newId() };
    if (view === 'returns') this.resetReturn(this.can('stock.issue') ? 'farm_return' : 'purchase_return');
    if (view === 'eggs') this.resetEggs();
    if (view === 'products') this.resetProduct();
    return this.run(this.reload);
  }
  reload = async () => {
    await this.loadLookups();
    if (this.view === 'onhand') this.stock = (await this.api.get('/stock')).stock;
    if (this.view === 'eggs' && this.can('stock.view')) this.eggStock = await this.api.get('/eggs');
    if (this.view === 'products') this.productList = (await this.api.get('/products')).products;
    if (['entries', 'returns'].includes(this.view) && this.can('stock.view')) {
      const r = await this.api.get('/stock/documents');
      this.entries = r.documents; this.more = r.more;
    }
  };
  older() {
    return this.run(async () => {
      const r = await this.api.get('/stock/documents?before=' + this.entries[this.entries.length - 1].docId);
      this.entries = [...this.entries, ...r.documents]; this.more = r.more;
    });
  }

  onHandText(s: any) {
    if (s.stockUnit.name === s.baseUnit) return `${this.milli(s.quantityMilli)} ${s.baseUnit}`;
    return `${s.whole} ${s.stockUnit.name}${s.looseMilli ? ` + ${this.milli(s.looseMilli)} ${s.baseUnit}` : ''}`;
  }
  newLine() { return { productId: null, unit: '', quantity: '', rate: '', free: false, batchCode: '', expiryDate: '' }; }
  pickProduct(line: any) { line.unit = this.unitsOf(line.productId).find(u => u.stockUnit)?.name ?? ''; }
  preview(line: any) { return line.free ? 0 : linePreview(line.quantity, line.rate); }
  total() { return this.form.lines.reduce((sum: number, l: any) => sum + (this.preview(l) ?? 0), 0); }

  private filled(lines: any[]) {
    for (const l of lines) {
      this.require(l.productId, 'Choose the product on every row.');
      this.require(String(l.quantity).trim(), 'Enter the quantity on every row.');
      this.require(l.unit, 'Choose the unit on every row.');
    }
    return lines;
  }
  private async send(body: any, again: () => void) {
    await this.api.post('/stock/documents', body);
    again();
    await this.reload();
  }

  resetPurchase(kind: string) {
    this.form = { kind, date: this.today, accountId: null, note: '', lines: [this.newLine()], paid: '', paidFrom: '',
      requestId: this.newId(), paymentId: this.newId() };
  }
  savePurchase() {
    return this.run(async () => {
      const f = this.form, buying = f.kind === 'purchase';
      const lines = this.filled(f.lines).map((l: any) => {
        const ratePaisa = l.free ? '0' : this.require(toPaisaRate(l.rate), 'Enter the cost rate, or mark the row as free goods.');
        return { productId: l.productId, unit: l.unit, quantity: String(l.quantity).trim(), ratePaisa,
          ...(buying ? { free: l.free } : {}), batchCode: l.batchCode, ...(l.expiryDate ? { expiryDate: l.expiryDate } : {}) };
      });
      const body: any = { kind: f.kind, date: f.date, note: f.note, requestId: f.requestId, lines };
      if (buying) body.accountId = this.require(f.accountId, 'Choose the supplier.');
      if (buying && String(f.paid).trim()) {
        body.payment = { amountPaisa: this.require(toPaisa(f.paid), 'Check the amount paid.'), from: this.side(f.paidFrom, 'paid from'),
          requestId: f.paymentId };
      }
      await this.send(body, () => this.resetPurchase(f.kind));
    }, 'Saved.');
  }

  private tags() {
    const f = this.form;
    this.require(f.unitId, 'Choose the farm.');
    const [type, id] = String(f.group).split(':');
    this.require(id, 'Choose the flock or batch.');
    return { unitId: f.unitId, ...(type === 'flock' ? { flockId: Number(id) } : { batchId: Number(id) }) };
  }
  saveIssue() {
    return this.run(async () => {
      const f = this.form;
      const body = { kind: 'farm_issue', date: f.date, note: f.note, requestId: f.requestId, tags: this.tags(),
        lines: this.filled(f.lines).map((l: any) => ({ productId: l.productId, unit: l.unit, quantity: String(l.quantity).trim() })) };
      await this.send(body, () => { this.form = { ...f, note: '', lines: [this.newLine()], requestId: this.newId() }; });
    }, 'Stock issued.');
  }

  resetReturn(kind: string) {
    this.form = { kind, date: this.today, sourceDocId: null, note: '', lines: [], requestId: this.newId() };
    this.source = null;
  }
  sources() {
    const wanted = this.form.kind === 'farm_return' ? 'farm_issue' : 'purchase';
    return this.entries.filter(d => d.kind === wanted && !d.voided);
  }
  loadSource(docId: number | null) {
    this.source = null; this.form.lines = [];
    if (!docId) return;
    return this.run(async () => {
      this.source = await this.api.get('/stock/documents/' + docId);
      this.form.lines = this.source.lines.map((l: any) => {
        const current = this.unitsOf(l.productId).map(u => u.name);
        return { sourceLineId: l.lineId, product: l.product, original: `${l.quantity} ${l.unit}`, unit: l.unit, quantity: '',
          units: [...new Set([l.unit, ...current])] };
      });
    });
  }
  saveReturn() {
    return this.run(async () => {
      const f = this.form;
      const lines = f.lines.filter((l: any) => String(l.quantity).trim())
        .map((l: any) => ({ sourceLineId: l.sourceLineId, unit: l.unit, quantity: String(l.quantity).trim() }));
      this.require(lines.length, 'Enter what came back.');
      await this.send({ kind: f.kind, date: f.date, note: f.note, requestId: f.requestId, sourceDocId: f.sourceDocId, lines },
        () => this.resetReturn(f.kind));
    }, 'Return saved.');
  }

  resetEggs(keep: any = {}) {
    this.form = { kind: keep.kind ?? (this.can('eggs.collect') ? 'egg_collection' : 'opening_eggs'), date: keep.date ?? this.today,
      unitId: keep.unitId ?? null, batchId: keep.batchId ?? null, perCarton: keep.perCarton ?? 360, requestId: this.newId(),
      grades: EGG_GRADES.map(g => ({ ...g, cartons: null, trays: null, loose: null })) };
  }
  eggsOf(g: any) { return (g.cartons || 0) * (this.form.perCarton || 360) + (g.trays || 0) * 30 + (g.loose || 0); }
  gradeLabel(key: string) { return EGG_GRADES.find(g => g.key === key)?.label ?? key; }
  saveEggs() {
    return this.run(async () => {
      const f = this.form;
      this.require(f.unitId && f.batchId, 'Choose the farm and batch.');
      const lines = f.grades.filter((g: any) => this.eggsOf(g))
        .map((g: any) => ({ grade: g.key, cartons: g.cartons || 0, trays: g.trays || 0, loose: g.loose || 0 }));
      this.require(lines.length, 'Enter at least one carton, tray or egg.');
      await this.send({ kind: f.kind, date: f.date, requestId: f.requestId, eggsPerCarton: f.perCarton,
        tags: { unitId: f.unitId, batchId: f.batchId }, lines }, () => this.resetEggs(f));
    }, 'Eggs saved.');
  }

  resetProduct() { this.product = { productId: null, name: '', category: 'feed', baseUnit: 'kg', active: true, units: [] }; }
  stockUnit(chosen: any) { for (const u of this.product.units) u.stockUnit = u === chosen; }
  unitText(p: any) { return p.units.map((u: any) => `${u.name} = ${this.milli(u.sizeMilli)} ${p.baseUnit}`).join(', '); }
  editProduct(p: any) {
    this.product = { productId: p.productId, name: p.name, category: p.category, baseUnit: p.baseUnit, active: p.active, version: p.version,
      units: p.units.map((u: any) => ({ name: u.name, size: this.milli(u.sizeMilli), stockUnit: u.stockUnit,
        price: u.salePricePaisa ? String(u.salePricePaisa / 100) : '' })) };
  }
  saveProduct() {
    return this.run(async () => {
      const p = this.product;
      this.require(p.name.trim(), 'Enter the product name.');
      const units = p.units.filter((u: any) => u.name.trim()).map((u: any) => ({ name: u.name.trim(), size: String(u.size).trim(),
        stockUnit: u.stockUnit,
        ...(String(u.price).trim() ? { salePricePaisa: this.require(toPaisa(u.price), 'Check the selling price.') } : {}) }));
      if (p.productId) {
        await this.api.put('/products/' + p.productId, { name: p.name, category: p.category, units, active: p.active, version: p.version });
      } else await this.api.post('/products', { name: p.name, category: p.category, baseUnit: p.baseUnit, units });
      this.resetProduct();
      await this.reload();
    }, 'Product saved.');
  }

  isEgg(kind: string) { return ['egg_collection', 'opening_eggs', 'egg_sale', 'egg_return'].includes(kind); }
  isSale(kind: string) { return ['sale', 'sales_return', 'egg_sale', 'egg_return'].includes(kind); }
  showEntry(row: any) {
    return this.run(async () => {
      const d = await this.api.get('/stock/documents/' + row.docId);
      d.document.number = row.number;
      this.detail = d;
    });
  }
  printEntry() {
    const d = this.detail, costs = this.can('costs.view') && !this.isEgg(d.document.kind);
    printDocument({ business: this.businessName, title: this.kindName(d.document.kind),
      facts: [['Number', this.docName(d.document)], ['Date', d.document.date], ['Supplier', d.document.accountName ?? ''],
        ['Farm', this.tagText(d.document)], ['Note', d.document.note]],
      columns: ['Item', 'Quantity', ...(costs ? ['Value'] : [])],
      rows: [...d.lines.map((l: any) => [l.product, `${l.quantity} ${l.unit}`, ...(costs ? [this.rupees(l.amountPaisa)] : [])]),
        ...d.eggs.map((e: any) => [this.gradeLabel(e.grade), String(e.eggs)])],
      totals: costs ? [['Total', this.rupees(d.document.amountPaisa)]] : undefined });
  }
}

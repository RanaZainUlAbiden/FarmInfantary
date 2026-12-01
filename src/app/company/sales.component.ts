import { Component, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CompanyScreen } from './company-screen';
import { MessagesComponent } from './messages.component';
import { EGG_GRADES, toPaisa, toPaisaRate, linePreview } from './company-api';
import { printDocument, PrintDoc } from './company-print';

const VIEWS = [
  { key: 'sale', label: 'Product Sales', needs: 'sales.create' },
  { key: 'sales_return', label: 'Sales Returns', needs: 'sales.create' },
  { key: 'bird_sale', label: 'Bird Sales', needs: 'sales.create' },
  { key: 'egg_sale', label: 'Egg Sales', needs: 'sales.create' },
  { key: 'egg_return', label: 'Egg Returns', needs: 'sales.create' },
  { key: 'hen_sale', label: 'Hen Sales', needs: 'sales.create' },
  { key: 'all', label: 'All sales', needs: 'sales.view' },
];

@Component({
  selector: 'co-sales',
  standalone: true,
  imports: [FormsModule, MessagesComponent],
  template: `
    <div class="co-sub">
      @for (v of views; track v.key) { <button type="button" [class.on]="view === v.key" (click)="choose(v.key)">{{ v.label }}</button> }
    </div>
    <co-messages [screen]="this" (confirm)="confirmVoid(afterVoid)" />
    @if (lastSaved) {
      <div class="co-row" style="margin:0 0 12px"><button type="button" class="co-primary" (click)="printSale(lastSaved)">Print bill</button></div>
    }

    @if (view !== 'all') {
      <section class="co-card">
        <div class="co-grid">
          <label>Date<input type="date" [(ngModel)]="form.date" name="date" [max]="today"></label>

          @if (is('sale', 'bird_sale', 'egg_sale', 'hen_sale')) {
            <label>Buyer (customer or broker)<select [(ngModel)]="form.accountId" name="buyer"><option [ngValue]="null">Select buyer</option>
              @for (a of accountsOf('customer', 'broker'); track a.accountId) { <option [ngValue]="a.accountId">{{ a.name }} ({{ a.kind }})</option> }
            </select></label>
          }
          @if (is('egg_return')) {
            <label>Returned by (optional)<select [(ngModel)]="form.accountId" name="returner"><option [ngValue]="null">Not recorded</option>
              @for (a of accountsOf('customer', 'broker'); track a.accountId) { <option [ngValue]="a.accountId">{{ a.name }}</option> }
            </select></label>
          }
          @if (is('bird_sale', 'hen_sale', 'egg_return')) {
            <label>Farm<select [(ngModel)]="form.unitId" name="farm" (ngModelChange)="form.groupId = null; alive = null">
              <option [ngValue]="null">Select farm</option>
              @for (u of lookups.farms; track u.unitId) { <option [ngValue]="u.unitId">{{ u.name }}</option> }</select></label>
          }
          @if (is('bird_sale')) {
            <label>Flock<select [(ngModel)]="form.groupId" name="flock"><option [ngValue]="null">Select flock</option>
              @for (f of flocksOf(form.unitId); track f.flockId) { <option [ngValue]="f.flockId">{{ f.name }}</option> }</select></label>
          }
          @if (is('hen_sale', 'egg_return')) {
            <label>Batch<select [(ngModel)]="form.groupId" name="batch" (ngModelChange)="loadAlive($event)"><option [ngValue]="null">Select batch</option>
              @for (b of batchesOf(form.unitId); track b.batchId) { <option [ngValue]="b.batchId">{{ b.name }}</option> }</select></label>
          }
          @if (is('hen_sale')) {
            <label>Rate type<select [(ngModel)]="form.basis" name="basis"><option value="hen">Per hen</option><option value="kg">Per kg of net weight</option></select></label>
            <label>Number of hens<input type="number" [(ngModel)]="form.hens" name="hens" min="1"></label>
          }
          @if (is('bird_sale') || (is('hen_sale') && form.basis === 'kg')) {
            <label>Empty vehicle weight (kg)<input [(ngModel)]="form.empty" name="empty" inputmode="decimal"></label>
            <label>Loaded vehicle weight (kg)<input [(ngModel)]="form.loaded" name="loaded" inputmode="decimal"></label>
          }
          @if (is('bird_sale', 'hen_sale')) {
            <label>{{ is('hen_sale') && form.basis === 'hen' ? 'Rate per hen (Rs.)' : 'Rate per kg (Rs.)' }}
              <input [(ngModel)]="form.rate" name="rate" inputmode="decimal"></label>
          }
          @if (is('bird_sale', 'egg_sale', 'hen_sale')) {
            <label>Vehicle number<input [(ngModel)]="form.vehicle" name="vehicle" maxlength="40"></label>
            <label>Driver name<input [(ngModel)]="form.driverName" name="driverName" maxlength="80"></label>
            <label>Driver phone<input [(ngModel)]="form.driverPhone" name="driverPhone" maxlength="40"></label>
          }
          @if (is('egg_return')) {
            <label>Eggs per carton<input type="number" [(ngModel)]="form.perCarton" name="perCarton" min="30"></label>
          }
          @if (is('sales_return')) {
            <label>Original sale<select [(ngModel)]="form.sourceDocId" name="source" (ngModelChange)="loadSource($event)">
              <option [ngValue]="null">Select</option>
              @for (s of productSales(); track s.docId) { <option [ngValue]="s.docId">{{ s.date }} {{ docName(s) }} {{ s.accountName }}</option> }
            </select></label>
          }
          <label>Note<input [(ngModel)]="form.note" name="note" maxlength="500"></label>
        </div>

        @if (is('hen_sale') && alive !== null) { <p class="co-note"><span>Hens left in this batch:</span> {{ alive }}</p> }

        @if (is('sale')) {
          @for (line of form.lines; track line; let i = $index) {
            <div class="co-line">
              <label class="co-wide">Product<select [(ngModel)]="line.productId" [name]="'p' + i" (ngModelChange)="pickProduct(line)">
                <option [ngValue]="null">Select product</option>
                @for (p of lookups.products; track p.productId) { <option [ngValue]="p.productId">{{ p.name }}</option> }</select></label>
              <label>Quantity<input [(ngModel)]="line.quantity" [name]="'q' + i" inputmode="decimal"></label>
              <label>Unit<select [(ngModel)]="line.unit" [name]="'u' + i" (ngModelChange)="pickUnit(line)">
                @for (u of unitsOf(line.productId); track u.name) { <option [value]="u.name">{{ u.name }}</option> }</select></label>
              <label>Rate per unit (Rs.)<input [(ngModel)]="line.rate" [name]="'r' + i" inputmode="decimal" [disabled]="line.free"></label>
              <label class="co-check"><input type="checkbox" [(ngModel)]="line.free" [name]="'f' + i">Free</label>
              <div><span class="co-total">{{ rupees(line.free ? 0 : preview(line.quantity, line.rate)) }}</span>
                @if (form.lines.length > 1) { <button type="button" (click)="form.lines.splice(i, 1)">Remove row</button> }</div>
            </div>
          }
          <div class="co-row"><button type="button" (click)="form.lines.push(newLine())">Add row</button></div>
        }

        @if (is('egg_sale')) {
          @for (line of form.lines; track line; let i = $index) {
            <div class="co-line">
              <label>Egg type<select [(ngModel)]="line.grade" [name]="'g' + i">
                @for (g of grades; track g.key) { <option [value]="g.key">{{ g.label }}</option> }</select></label>
              <label>Sold<select [(ngModel)]="line.basis" [name]="'b' + i"><option value="egg">Per egg</option><option value="tray">Per tray of 30</option><option value="carton">Per carton</option></select></label>
              <label>Quantity<input type="number" [(ngModel)]="line.quantity" [name]="'eq' + i" min="1"></label>
              @if (line.basis === 'carton') { <label>Eggs per carton<input type="number" [(ngModel)]="line.perCarton" [name]="'pc' + i" min="30"></label> }
              <label>Rate (Rs.)<input [(ngModel)]="line.rate" [name]="'er' + i" inputmode="decimal"></label>
              <div><span class="co-total">{{ rupees(preview(line.quantity, line.rate)) }}</span>
                <div class="co-note">{{ eggsIn(line) }} <span>eggs</span></div>
                @if (form.lines.length > 1) { <button type="button" (click)="form.lines.splice(i, 1)">Remove row</button> }</div>
            </div>
          }
          <div class="co-row"><button type="button" (click)="form.lines.push(newEggLine())">Add row</button></div>
          @if (eggStock) {
            <p class="co-note"><span>In stock:</span>
              @for (g of grades; track g.key) { <span> {{ g.label }} {{ eggStock.totals[g.key] }} ·</span> }
              <span>The oldest eggs are sold first.</span></p>
          }
        }

        @if (is('egg_return')) {
          <p class="co-note">An egg return is a swap, not a refund. The same number of Normal eggs is given from this batch. Returned broken eggs are waste. No money moves.</p>
          @for (g of form.grades; track g.key) {
            <div class="co-line"><strong>{{ g.label }}</strong>
              <label>Cartons<input type="number" [(ngModel)]="g.cartons" [name]="g.key + 'c'" min="0"></label>
              <label>Trays<input type="number" [(ngModel)]="g.trays" [name]="g.key + 't'" min="0"></label>
              <label>Loose eggs<input type="number" [(ngModel)]="g.loose" [name]="g.key + 'l'" min="0"></label>
              <span class="co-total">{{ swapEggs(g) }} <span>eggs</span></span></div>
          }
          <p class="co-total"><span>Normal eggs to give</span> {{ swapTotal() }}</p>
        }

        @if (is('sales_return') && form.lines.length) {
          @for (line of form.lines; track line.sourceLineId; let i = $index) {
            <div class="co-line">
              <div class="co-wide"><strong>{{ line.product }}</strong><div class="co-note"><span>Originally</span> {{ line.original }}</div></div>
              <label>Quantity coming back<input [(ngModel)]="line.quantity" [name]="'rq' + i" inputmode="decimal"></label>
              <label>Unit<select [(ngModel)]="line.unit" [name]="'ru' + i">@for (u of line.units; track u) { <option [value]="u">{{ u }}</option> }</select></label>
            </div>
          }
          <p class="co-note">The buyer's account falls by what they were charged. No money is paid back here; use a payment voucher for that.</p>
        }

        @if (is('sale', 'bird_sale', 'egg_sale', 'hen_sale')) {
          <p class="co-total"><span>Total</span> {{ rupees(total()) }}</p>
          @if (can('money.receive')) {
            <h3>Received now (optional)</h3>
            <div class="co-grid">
              <label>Amount in rupees<input [(ngModel)]="form.received" name="received" inputmode="decimal"></label>
              <label>Received into<select [(ngModel)]="form.receivedInto" name="receivedInto"><option value="">Select</option><option value="cash">Cash</option>
                @for (b of lookups.bankAccounts; track b.bankAccountId) { <option [value]="'bank:' + b.bankAccountId">{{ b.name }}</option> }</select></label>
            </div>
          }
          <p class="co-note">What is not received now stays on the buyer's account. An earlier advance is used automatically.</p>
        }
        <div class="co-row"><button type="button" class="co-primary" [disabled]="busy" (click)="save()">Save sale entry</button></div>
      </section>
    } @else {
      <section class="co-card"><div class="co-scroll"><table>
        <tr><th>Date</th><th>Entry</th><th>Buyer</th><th>Note</th><th class="num">Amount</th><th></th></tr>
        @for (s of sales; track s.docId) {
          <tr [class.void]="s.voided"><td>{{ s.date }}</td><td><span>{{ kindName(s.kind) }}</span> {{ docName(s) }}</td><td>{{ s.accountName }}</td>
            <td>{{ s.voidReason || s.note }}</td><td class="num">{{ s.kind === 'egg_return' ? '—' : rupees(s.amountPaisa) }}</td>
            <td><button type="button" (click)="printSale(s.docId)">Print</button>
              @if (!s.voided && can('sales.void')) {
                <button type="button" class="co-danger" (click)="askVoid('/sales/' + s.docId + '/void', docName(s))">Void</button>
              }</td></tr>
        } @empty { <tr><td colspan="6">No sales yet.</td></tr> }
      </table></div>
      @if (more) { <div class="co-row"><button type="button" (click)="older()">Show older</button></div> }
      <p class="co-note">To correct a sale, void it with a reason and enter it again. Money already received stays on the buyer's account.</p></section>
    }
  `,
})
export class SalesComponent extends CompanyScreen implements OnInit {
  views: typeof VIEWS = [];
  view = '';
  grades = EGG_GRADES;
  form: any = { lines: [], grades: [] };
  sales: any[] = [];
  more = false;
  eggStock: any = null;
  alive: number | null = null;
  lastSaved: number | null = null;

  ngOnInit() {
    this.views = VIEWS.filter(v => this.can(v.needs));
    return this.choose(this.views[0]?.key ?? 'all');
  }
  choose(view: string) {
    this.view = view; this.voiding = null; this.lastSaved = null;
    this.reset();
    return this.run(this.reload);
  }
  reload = async () => {
    await this.loadLookups();
    if (this.view === 'egg_sale' && this.can('stock.view')) this.eggStock = await this.api.get('/eggs');
    if (['all', 'sales_return'].includes(this.view) && this.can('sales.view')) {
      const r = await this.api.get('/sales' + (this.view === 'sales_return' ? '?kind=sale' : ''));
      this.sales = r.sales; this.more = r.more;
    }
  };
  afterVoid = () => this.reload();
  older() {
    return this.run(async () => {
      const kind = this.view === 'sales_return' ? 'kind=sale&' : '';
      const r = await this.api.get(`/sales?${kind}before=${this.sales[this.sales.length - 1].docId}`);
      this.sales = [...this.sales, ...r.sales]; this.more = r.more;
    });
  }

  is(...views: string[]) { return views.includes(this.view); }
  newLine() { return { productId: null, unit: '', quantity: '', rate: '', free: false }; }
  newEggLine() { return { grade: 'normal', basis: 'tray', quantity: null, perCarton: 360, rate: '' }; }
  reset() {
    const keep = this.form?.date;
    this.form = { date: keep || this.today, note: '', accountId: null, unitId: null, groupId: null, basis: 'hen', hens: null,
      empty: '', loaded: '', rate: '', vehicle: '', driverName: '', driverPhone: '', perCarton: 360, sourceDocId: null,
      received: '', receivedInto: '', requestId: this.newId(), receiptId: this.newId(),
      lines: this.view === 'egg_sale' ? [this.newEggLine()] : this.view === 'sales_return' ? [] : [this.newLine()],
      grades: EGG_GRADES.filter(g => g.key !== 'normal').map(g => ({ ...g, cartons: null, trays: null, loose: null })) };
    this.alive = null;
  }

  pickProduct(line: any) { line.unit = this.unitsOf(line.productId).find(u => u.stockUnit)?.name ?? ''; this.pickUnit(line); }
  pickUnit(line: any) {
    const price = this.unitsOf(line.productId).find(u => u.name === line.unit)?.salePricePaisa;
    line.rate = price ? String(price / 100) : '';
  }
  preview(quantity: unknown, rate: unknown) { return linePreview(quantity, rate); }
  eggsIn(line: any) { return (line.quantity || 0) * (line.basis === 'tray' ? 30 : line.basis === 'carton' ? line.perCarton || 360 : 1); }
  swapEggs(g: any) { return (g.cartons || 0) * (this.form.perCarton || 360) + (g.trays || 0) * 30 + (g.loose || 0); }
  swapTotal() { return this.form.grades.reduce((sum: number, g: any) => sum + this.swapEggs(g), 0); }
  netWeight(): string | null {
    const grams = (v: string) => /^\d{1,10}(\.\d{1,3})?$/.test(String(v).trim()) ? Math.round(Number(v) * 1000) : null;
    const empty = grams(this.form.empty), loaded = grams(this.form.loaded);
    return empty === null || loaded === null || loaded <= empty ? null : this.milli(loaded - empty);
  }
  total(): number | null {
    if (this.view === 'bird_sale') return this.netWeight() === null ? null : linePreview(this.netWeight(), this.form.rate);
    if (this.view === 'hen_sale') {
      const quantity = this.form.basis === 'kg' ? this.netWeight() : this.form.hens;
      return quantity === null ? null : linePreview(quantity, this.form.rate);
    }
    return this.form.lines.reduce((sum: number, l: any) => sum + (l.free ? 0 : linePreview(l.quantity, l.rate) ?? 0), 0);
  }

  loadAlive(batchId: number | null) {
    this.alive = null;
    if (this.view !== 'hen_sale' || !batchId) return;
    return this.run(async () => { this.alive = (await this.api.get('/hens-alive?batchId=' + batchId)).alive; });
  }
  productSales() { return this.sales.filter(s => s.kind === 'sale' && !s.voided); }
  loadSource(docId: number | null) {
    this.form.lines = [];
    if (!docId) return;
    return this.run(async () => {
      const d = await this.api.get('/sales/' + docId);
      this.form.lines = d.goods.map((l: any) => ({ sourceLineId: l.lineId, product: l.product, original: `${l.quantity} ${l.unit}`,
        unit: l.unit, quantity: '', units: [l.unit] }));
    });
  }

  private rate(text: unknown, problem = 'Enter the rate.') { return this.require(toPaisaRate(text), problem); }

  private body() {
    const f = this.form, view = this.view;
    const body: any = { kind: view, date: this.require(f.date, 'Choose the date.'), note: f.note, requestId: f.requestId };
    if (this.is('sale', 'bird_sale', 'egg_sale', 'hen_sale')) body.accountId = this.require(f.accountId, 'Choose the buyer.');
    if (this.is('bird_sale', 'egg_sale', 'hen_sale')) Object.assign(body, { vehicle: f.vehicle, driverName: f.driverName, driverPhone: f.driverPhone });
    if (this.is('bird_sale', 'hen_sale', 'egg_return')) {
      this.require(f.unitId && f.groupId, view === 'bird_sale' ? 'Choose the farm and flock.' : 'Choose the farm and batch.');
      body.tags = { unitId: f.unitId, [view === 'bird_sale' ? 'flockId' : 'batchId']: f.groupId };
    }
    const weights = () => {
      body.emptyWeight = this.require(String(f.empty).trim(), 'Enter the empty weight.');
      body.loadedWeight = this.require(String(f.loaded).trim(), 'Enter the loaded weight.');
    };
    switch (view) {
      case 'sale':
        body.lines = f.lines.map((l: any) => {
          this.require(l.productId && l.unit && String(l.quantity).trim(), 'Fill in the product, quantity and unit on every row.');
          return { productId: l.productId, unit: l.unit, quantity: String(l.quantity).trim(), free: l.free,
            ratePaisa: l.free ? '0' : this.rate(l.rate, 'Enter a selling price, or mark the row as free.') };
        });
        break;
      case 'bird_sale': weights(); body.ratePaisa = this.rate(f.rate); break;
      case 'hen_sale':
        body.basis = f.basis; body.hens = this.require(f.hens, 'Enter the number of hens.'); body.ratePaisa = this.rate(f.rate);
        if (f.basis === 'kg') weights();
        break;
      case 'egg_sale':
        body.lines = f.lines.map((l: any) => ({ grade: l.grade, basis: l.basis,
          quantity: this.require(l.quantity, 'Enter the quantity on every row.'),
          ...(l.basis === 'carton' ? { eggsPerCarton: l.perCarton || 360 } : {}), ratePaisa: this.rate(l.rate) }));
        break;
      case 'egg_return':
        if (f.accountId) body.accountId = f.accountId;
        body.eggsPerCarton = f.perCarton || 360;
        body.lines = f.grades.filter((g: any) => this.swapEggs(g))
          .map((g: any) => ({ grade: g.key, cartons: g.cartons || 0, trays: g.trays || 0, loose: g.loose || 0 }));
        this.require(body.lines.length, 'Enter the eggs that came back.');
        break;
      case 'sales_return':
        body.sourceDocId = this.require(f.sourceDocId, 'Choose the original sale.');
        body.lines = f.lines.filter((l: any) => String(l.quantity).trim())
          .map((l: any) => ({ sourceLineId: l.sourceLineId, unit: l.unit, quantity: String(l.quantity).trim() }));
        this.require(body.lines.length, 'Enter what came back.');
        break;
    }
    if (this.is('sale', 'bird_sale', 'egg_sale', 'hen_sale') && String(f.received).trim()) {
      body.receipt = { amountPaisa: this.require(toPaisa(f.received), 'Check the amount received.'),
        to: this.side(f.receivedInto, 'received into'), requestId: f.receiptId };
    }
    return body;
  }

  save() {
    return this.run(async () => {
      const saved = await this.api.post('/sales', this.body());
      this.reset();
      this.lastSaved = this.can('sales.view') ? saved.docId : null;
      await this.reload();
    }, 'Sale saved.');
  }

  printSale(docId: number) {
    return this.run(async () => printDocument(this.billOf(await this.api.get('/sales/' + docId))));
  }
  private billOf(d: any): PrintDoc {
    const s = d.sale, gradeLabel = (key: string) => EGG_GRADES.find(g => g.key === key)?.label ?? key;
    const facts: [string, string][] = [['Bill number', this.docName(s)], ['Date', s.date], ['Buyer', s.accountName ?? ''],
      ['Farm', [s.unitName, s.flockName ?? s.batchName].filter(Boolean).join(' / ')], ['Vehicle number', s.details.vehicle ?? ''],
      ['Driver name', s.details.driverName ?? ''], ['Driver phone', s.details.driverPhone ?? ''], ['Note', s.note]];
    if (s.voidedAt) facts.unshift(['VOID', s.voidReason]);
    const title = this.kindName(s.kind);
    if (s.kind === 'egg_return') {
      const given = s.details.returned.reduce((n: number, r: any) => n + r.eggs, 0);
      return { business: this.businessName, title, facts, columns: ['Returned egg type', 'Eggs'],
        rows: s.details.returned.map((r: any) => [gradeLabel(r.grade), String(r.eggs)]),
        totals: [['Normal eggs given in exchange', String(given)]], footer: 'Replacement only. No money is paid back.' };
    }
    let columns: string[], rows: string[][];
    if (d.goods.length) {
      columns = ['Product', 'Quantity', 'Rate', 'Amount'];
      rows = d.goods.map((g: any) => [g.product, `${g.quantity} ${g.unit}`,
        g.ratePaisa ? this.rupees(Math.round(Number(g.ratePaisa))) : '', this.rupees(g.amountPaisa)]);
    } else {
      columns = ['Item', 'Quantity', 'Rate', 'Amount'];
      rows = d.items.map((i: any) => {
        const rate = this.rupees(Math.round(Number(i.ratePaisa)));
        const weights = i.netWeight ? ` (${this.milli(i.loadedWeight)} - ${this.milli(i.emptyWeight)} = ${this.milli(i.netWeight)} kg)` : '';
        if (i.item === 'egg') return [gradeLabel(i.grade), `${i.quantity} ${i.basis}${i.basis === 'egg' ? '' : ` (${i.eggs} eggs)`}`, rate, this.rupees(i.amountPaisa)];
        if (i.item === 'hen') return ['Hens', `${i.hens}${weights}`, rate, this.rupees(i.amountPaisa)];
        return ['Birds', `${this.milli(i.netWeight)} kg${weights}`, rate, this.rupees(i.amountPaisa)];
      });
    }
    const totals: [string, string][] = [['Total', this.rupees(s.amountPaisa)]];
    if (d.settledPaisa !== null) totals.push(['Paid against this bill', this.rupees(d.settledPaisa)],
      ['Still to pay on this bill', this.rupees(s.amountPaisa - d.settledPaisa)]);
    return { business: this.businessName, title, facts, columns, rows, totals };
  }
}

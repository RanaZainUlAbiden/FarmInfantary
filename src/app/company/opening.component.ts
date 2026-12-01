/**
 * Opening figures for the switch to the new app: the sheet to check and agree,
 * and the past figures of flocks and batches that are already running. Cash,
 * bank, debts, stock, eggs and assets are entered on their own screens.
 */
import { Component, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CompanyScreen } from './company-screen';
import { MessagesComponent } from './messages.component';
import { toPaisa, EGG_GRADES } from './company-api';
import { printDocument } from './company-print';

const AMOUNTS: { key: string; label: string; only?: 'flock' | 'batch' }[] = [
  { key: 'chicksCost', label: 'Chicks cost so far' }, { key: 'feedCost', label: 'Feed cost so far' },
  { key: 'medicineCost', label: 'Medicine cost so far' }, { key: 'vaccineCost', label: 'Vaccine cost so far' },
  { key: 'otherStockCost', label: 'Other stock cost so far' }, { key: 'expenses', label: 'Expenses so far' },
  { key: 'wages', label: 'Wages so far' }, { key: 'birdSales', label: 'Bird sales so far', only: 'flock' },
  { key: 'eggSales', label: 'Egg sales so far', only: 'batch' }, { key: 'henSales', label: 'Hen sales so far', only: 'batch' },
  { key: 'otherIncome', label: 'Other income so far' },
];

@Component({
  selector: 'co-opening',
  standalone: true,
  imports: [FormsModule, MessagesComponent],
  template: `
    <co-messages [screen]="this" (confirm)="confirmVoid(reload)" />
    <section class="co-card">
      <h2>Before you start</h2>
      <p class="co-note">Enter checked figures for one switch date. Cash, bank balances and amounts owed or lent are entered on the Money tab. Opening stock and eggs are on the Stock tab. Assets owned before are under Expenses and more. Do not copy old transactions.</p>
    </section>

    @if (can('money.opening') && data) {
      <section class="co-card">
        <h2>Flocks and batches already running</h2>
        <p class="co-note">These figures appear only in flock and batch reports. They never change cash, bank, amounts owed or stock. Enter bird deaths and feed so far in Flock Health.</p>
        <div class="co-grid">
          <label>Flock or batch<select [(ngModel)]="form.group" name="group">
            <option value="">Select</option>
            @for (g of waiting(); track g.type + g.id) { <option [value]="g.type + ':' + g.id">{{ g.name }} ({{ g.type }})</option> }
          </select></label>
          <label>New app records start on<input type="date" [(ngModel)]="form.startDate" name="startDate" [max]="today"></label>
          @for (f of shownAmounts(); track f.key) { <label>{{ f.label }}<input [(ngModel)]="form.amounts[f.key]" [name]="f.key" inputmode="decimal"></label> }
          @if (groupType() === 'batch') { <label>Hens sold before that day<input type="number" [(ngModel)]="form.hensSold" name="hensSold" min="0"></label> }
          <label>Note<input [(ngModel)]="form.note" name="note" maxlength="500"></label>
        </div>
        <div class="co-row"><button type="button" class="co-primary" [disabled]="busy" (click)="save()">Save opening figures</button></div>
        <div class="co-scroll"><table>
          <tr><th>Name</th><th>Start date</th><th class="num">Costs</th><th class="num">Income</th><th class="num">Hens sold</th><th></th></tr>
          @for (o of data.openings; track o.openingId) {
            <tr><td>{{ o.name }}</td><td>{{ o.startDate }}</td><td class="num">{{ rupees(costOf(o)) }}</td><td class="num">{{ rupees(incomeOf(o)) }}</td>
              <td class="num">{{ o.hensSold || '' }}</td>
              <td>@if (can('money.void')) { <button type="button" class="co-danger" (click)="askVoid('/openings/groups/' + o.openingId + '/void', o.name)">Void</button> }</td></tr>
          } @empty { <tr><td colspan="6">Nothing added yet.</td></tr> }
        </table></div>
      </section>
    }

    @if (sheet) {
      <section class="co-card">
        <h2>Opening figures to agree</h2>
        <div class="co-row" style="margin-top:0"><button type="button" (click)="print()">Print</button>
          <button type="button" [disabled]="busy" (click)="refresh()">Refresh</button></div>
        @if (sheet.dates.length > 1) { <p class="co-error">These figures have different dates. Check that they all belong to the same switch.</p> }
        <div class="co-scroll"><table><tr><th>Figure</th><th class="num">Amount</th></tr>
          @for (r of totalRows(); track r[0]) { <tr><td>{{ r[0] }}</td><td class="num">{{ r[1] }}</td></tr> }
        </table></div>
      </section>
      @if (missingRows().length) {
        <section class="co-card"><h2>Nothing entered yet for these</h2>
          <p class="co-note">Some may correctly have no opening figure. Check each one.</p>
          <div class="co-scroll"><table><tr><th>Type</th><th>Name</th></tr>
            @for (r of missingRows(); track $index) { <tr><td>{{ r[0] }}</td><td>{{ r[1] }}</td></tr> }
          </table></div>
        </section>
      }
      <section class="co-card"><h2>Every opening figure</h2><div class="co-scroll"><table>
        <tr><th>Type</th><th>Name</th><th>Details</th><th>Date</th><th class="num">Amount</th></tr>
        @for (r of detailRows(); track $index) { <tr><td>{{ r[0] }}</td><td>{{ r[1] }}</td><td>{{ r[2] }}</td><td>{{ r[3] }}</td><td class="num">{{ r[4] }}</td></tr> }
        @empty { <tr><td colspan="5">Nothing added yet.</td></tr> }
      </table></div></section>
    }
  `,
})
export class OpeningComponent extends CompanyScreen implements OnInit {
  data: any = null;
  sheet: any = null;
  form: any = {};

  ngOnInit() { this.reset(); return this.refresh(); }
  refresh() { return this.run(() => this.reload()); }
  reload = async () => {
    this.data = this.can('money.opening') ? await this.api.get('/openings/groups') : null;
    // The sheet shows every kind of figure, so it needs all four permissions.
    this.sheet = this.canSeeSheet() ? await this.api.get('/openings/sheet') : null;
  };
  canSeeSheet() { return ['reports.view', 'accounts.view', 'money.view', 'costs.view'].every(p => this.can(p)); }

  private reset() {
    this.form = { group: '', startDate: this.form.startDate || this.today, amounts: {}, hensSold: null, note: '', requestId: this.newId() };
  }
  groupType() { return this.form.group.split(':')[0] as 'flock' | 'batch' | ''; }
  shownAmounts() { const type = this.groupType(); return type ? AMOUNTS.filter(f => !f.only || f.only === type) : []; }
  waiting() { return this.data.groups.filter((g: any) => !this.data.openings.some((o: any) => o[g.type + 'Id'] === g.id)); }
  private sum(o: any, income: boolean) {
    const keys = ['birdSales', 'eggSales', 'henSales', 'otherIncome'];
    return AMOUNTS.filter(f => keys.includes(f.key) === income).reduce((total, f) => total + o[f.key], 0);
  }
  costOf(o: any) { return this.sum(o, false); }
  incomeOf(o: any) { return this.sum(o, true); }

  save() {
    return this.run(async () => {
      const type = this.require(this.groupType(), 'Choose the flock or batch.');
      const body: any = { [type + 'Id']: Number(this.form.group.split(':')[1]), startDate: this.form.startDate,
        note: this.form.note, requestId: this.form.requestId };
      for (const field of this.shownAmounts()) {
        const typed = String(this.form.amounts[field.key] ?? '').trim();
        if (typed && !/^0+(\.0{1,2})?$/.test(typed)) body[field.key] = this.require(toPaisa(typed), 'Check the opening amounts.');
      }
      if (type === 'batch' && this.form.hensSold) body.hensSold = this.form.hensSold;
      await this.api.post('/openings/groups', body);
      this.reset();
      await this.reload();
    }, 'Saved.');
  }

  // ── The sheet, on screen and on paper ────────────────────
  totalRows(): [string, string][] {
    const t = this.sheet.totals, money = (v: number) => this.rupees(v);
    return [['Cash and bank together', money(t.moneyPaisa)], ['Others owe us', money(t.theyOweUsPaisa)], ['We owe others', money(t.weOweThemPaisa)],
      ['Loans others owe us', money(t.loans.theyOweUsPaisa)], ['Loans we owe', money(t.loans.weOweThemPaisa)],
      ['Stock cost', money(t.stockPaisa)], ['Assets owned before', money(t.assetsPaisa)],
      ...EGG_GRADES.map(g => [`Eggs: ${g.label}`, String(this.sheet.eggGrades[g.key])] as [string, string])];
  }
  missingRows(): [string, string][] {
    const m = this.sheet.missing;
    return [...m.places.map((name: string) => ['Cash or bank', name]), ...m.accounts.map((a: any) => [a.kind, a.name]),
      ...m.groups.map((g: any) => [g.type, g.name])] as [string, string][];
  }
  detailRows(): string[][] {
    const s = this.sheet, money = (v: number) => this.rupees(v);
    return [
      ...s.places.filter((p: any) => p.amountPaisa !== null).map((p: any) => ['Cash or bank', p.name, '', p.date, money(p.amountPaisa)]),
      ...s.accounts.map((a: any) => [a.kind, a.name, a.amountPaisa > 0 ? 'Others owe us' : 'We owe others', a.date, money(Math.abs(a.amountPaisa))]),
      ...s.stock.map((x: any) => ['Opening stock', x.name, `${x.quantity} ${x.unit}`, x.date, money(x.amountPaisa)]),
      ...s.eggs.map((e: any) => ['Opening eggs', e.batch, `${e.grade}: ${e.eggs}`, e.date, '']),
      ...s.assets.map((x: any) => ['Asset owned before', x.name, '', x.date, money(x.amountPaisa)]),
      ...s.groups.flatMap((o: any) => [
        ...AMOUNTS.filter(f => o[f.key]).map(f => ['Flock and batch figures', o.name, f.label, o.startDate, money(o[f.key])]),
        ...(o.hensSold ? [['Flock and batch figures', o.name, `Hens sold before that day: ${o.hensSold}`, o.startDate, '']] : []),
      ]),
    ];
  }
  print() {
    const missing = this.missingRows().map(r => r.join(': ')).join(', ');
    printDocument({ business: this.businessName, title: 'Opening figures to agree', facts: [['Printed on', this.today]],
      columns: ['Type', 'Name', 'Details', 'Date', 'Amount'], rows: this.detailRows(), totals: this.totalRows(),
      footer: missing ? `Nothing entered yet for: ${missing}` : '' });
  }
}

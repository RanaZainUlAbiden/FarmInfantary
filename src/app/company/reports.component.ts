/**
 * Reports. Every figure is worked out by the server from the saved entries; this
 * screen only shows and prints them. The one thing it can save is an ushr amount.
 */
import { Component, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CompanyScreen } from './company-screen';
import { MessagesComponent } from './messages.component';
import { EGG_GRADES } from './company-api';
import { printDocument, PrintDoc } from './company-print';

type View = 'profit' | 'groups' | 'farms' | 'stock' | 'owed' | 'cash-book';
const VIEWS: { key: View; label: string; needs: string; dates: 'range' | 'asOf' | 'none' }[] = [
  { key: 'profit', label: 'Company profit', needs: 'reports.view', dates: 'range' },
  { key: 'groups', label: 'Flock and batch profit', needs: 'reports.view', dates: 'none' },
  { key: 'farms', label: 'Farm summary', needs: 'reports.view', dates: 'range' },
  { key: 'stock', label: 'Stock report', needs: 'stock.view', dates: 'asOf' },
  { key: 'owed', label: 'Amounts owed', needs: 'accounts.view', dates: 'asOf' },
  { key: 'cash-book', label: 'Daily cash book', needs: 'money.view', dates: 'range' },
];

const LINE_LABELS: [string, string][] = [
  ['productSales', 'Product sales, less returns'], ['birdSales', 'Bird sales'], ['eggSales', 'Egg sales'], ['henSales', 'Hen sales'],
  ['otherIncome', 'Other income'],
  ['productCost', 'Cost of products sold'], ['chicksCost', 'Chicks issued, less returns'], ['feedCost', 'Feed issued, less returns'],
  ['medicineCost', 'Medicine issued, less returns'], ['vaccineCost', 'Vaccine issued, less returns'],
  ['otherStockCost', 'Other stock issued, less returns'], ['expenses', 'Expenses'], ['wages', 'Wages'],
];
const INCOME_KEYS = ['productSales', 'birdSales', 'eggSales', 'henSales', 'otherIncome'];
const WARNINGS: Record<string, string> = {
  open: 'This flock or batch is still open, so these figures are not final.',
  no_chicks_cost: 'No chicks have been issued, so the chicks cost is missing.',
  no_feed_cost: 'No feed has been issued, so the feed cost is missing.',
  opening_eggs: 'Opening eggs of this batch have no cost here.',
  opening_figures: 'This includes figures from before the new app. They are not in company profit or the farm summary.',
  eggs_in_stock: 'Some eggs of this batch are not sold yet. Eggs in stock are not counted as income or value.',
};
const KIND_LABELS: Record<string, string> = { customer: 'Customer', supplier: 'Supplier', broker: 'Broker', worker: 'Worker', other: 'Other', loan: 'Loan' };

interface Row { label: string; value: string; strong?: boolean }

@Component({
  selector: 'co-reports',
  standalone: true,
  imports: [FormsModule, MessagesComponent],
  template: `
    <div class="co-sub">
      @for (v of shownViews; track v.key) {
        <button type="button" [class.on]="view === v.key" (click)="choose(v.key)">{{ v.label }}</button>
      }
    </div>
    <co-messages [screen]="this" (confirm)="confirmVoid(reload)" />

    <section class="co-card">
      <div class="co-grid">
        @if (current?.dates === 'range') {
          <label>From<input type="date" [(ngModel)]="from" name="from" [max]="today"></label>
          <label>To<input type="date" [(ngModel)]="to" name="to" [max]="today"></label>
        }
        @if (current?.dates === 'asOf') { <label>On date<input type="date" [(ngModel)]="asOf" name="asOf" [max]="today"></label> }
      </div>
      <div class="co-row">
        <button type="button" class="co-primary" [disabled]="busy" (click)="refresh()">Show report</button>
        <button type="button" [disabled]="busy || !data" (click)="print()">Print</button>
      </div>
    </section>

    @if (data && view === 'profit') {
      <div class="co-figures">
        <div class="co-figure"><span>Income</span><strong>{{ rupees(data.report.incomePaisa) }}</strong></div>
        <div class="co-figure"><span>Costs</span><strong>{{ rupees(data.report.costPaisa) }}</strong></div>
        <div class="co-figure"><span>{{ data.report.profitPaisa < 0 ? 'Loss' : 'Profit' }}</span><strong>{{ rupees(data.report.profitPaisa) }}</strong></div>
        <div class="co-figure"><span>Still unpaid by buyers</span><strong>{{ rupees(data.report.unpaidPaisa) }}</strong></div>
      </div>
      <section class="co-card"><div class="co-scroll"><table>
        <tr><th>Line</th><th class="num">Amount</th></tr>
        @for (r of lineRows(data.report); track r.label) { <tr [class.co-total]="r.strong"><td>{{ r.label }}</td><td class="num">{{ r.value }}</td></tr> }
      </table></div>
        <p class="co-note">Profit counts all sales, paid or not. Purchases are stock until sold or issued. Loans, opening figures, money the owner added, personal expenses, ushr and assets are not counted. Eggs have no cost of their own: the batch's feed and other costs are counted when issued.</p>
      </section>
      <section class="co-card"><h2>Product sales: all sales and money received</h2>
        <div class="co-scroll"><table>
          <tr><th>Line</th><th class="num">Amount</th></tr>
          @for (r of productRows(data.report.products); track r.label) { <tr><td>{{ r.label }}</td><td class="num">{{ r.value }}</td></tr> }
        </table></div>
        <p class="co-note">Each sale's own cost is matched to the share paid. For the whole company, profit on money received is not shown: how to share farm costs between part-paid farm sales is not agreed. It is shown for each closed flock and batch.</p>
      </section>
    }

    @if (data && view === 'groups' && !detail) {
      <section class="co-card"><div class="co-scroll"><table>
        <tr><th>Name</th><th>Farm</th><th>State</th><th class="num">Income</th><th class="num">Costs</th><th class="num">Profit</th><th class="num">Still unpaid</th><th></th></tr>
        @for (g of data.groups; track g.type + g.id) {
          <tr><td>{{ g.name }}</td><td>{{ g.farm }}</td><td>{{ g.status === 'active' ? 'Open' : 'Closed' }}</td>
            <td class="num">{{ rupees(g.incomePaisa) }}</td><td class="num">{{ rupees(g.costPaisa) }}</td><td class="num">{{ rupees(g.profitPaisa) }}</td>
            <td class="num">{{ rupees(g.unpaidPaisa) }}</td><td><button type="button" (click)="openGroup(g)">Details</button></td></tr>
        } @empty { <tr><td colspan="8">No flocks or batches yet.</td></tr> }
      </table></div></section>
    }
    @if (data && view === 'groups' && detail) {
      <div class="co-row" style="margin:0 0 12px"><button type="button" (click)="closeGroup()">Back to the list</button></div>
      <section class="co-card"><h2>{{ detail.report.name }}</h2>
        @for (w of detail.report.warnings; track w) { <p class="co-note">{{ warning(w) }}</p> }
        <div class="co-scroll"><table><tr><th>Line</th><th class="num">Amount</th></tr>
          @for (r of groupRows(detail.report); track r.label) { <tr [class.co-total]="r.strong"><td>{{ r.label }}</td><td class="num">{{ r.value }}</td></tr> }
        </table></div>
        <p class="co-note">Profit on money received matches the cost to the share of sales and income paid. It is shown only after the flock or batch is closed. Office costs are not shared out to flocks or batches.</p>
      </section>
      @if (detail.ushr) {
        <section class="co-card"><h2>Ushr</h2>
          @if (detail.ushr.assessment; as saved) {
            <div class="co-scroll"><table><tr><th>Line</th><th class="num">Amount</th></tr>
              @for (r of ushrRows(detail.ushr); track r.label) { <tr><td>{{ r.label }}</td><td class="num">{{ r.value }}</td></tr> }
            </table></div>
            @if (saved.profitPaisa !== detail.report.profitPaisa) {
              <p class="co-note">The profit has changed since this ushr was saved. The saved amount stays until you void it and save again.</p>
            }
            @if (can('personal.manage')) {
              <div class="co-row"><button type="button" class="co-danger" (click)="askVoid('/reports/ushr/' + saved.assessmentId + '/void', 'Ushr')">Void saved ushr</button></div>
            }
            <p class="co-note">Record ushr payments under Expenses and more.</p>
          } @else if (detail.report.profitPaisa > 0) {
            @if (can('personal.manage')) {
              <div class="co-grid"><label>Ushr rate (percent)<input [(ngModel)]="ushrRate" name="ushrRate" inputmode="decimal"></label></div>
              <div class="co-row"><button type="button" class="co-primary" [disabled]="busy" (click)="saveUshr()">Work out and save ushr</button></div>
              <p class="co-note">The profit above and the amount are saved together and do not change later. Saving moves no money.</p>
            }
          } @else { <p class="co-note">This flock has no profit, so no ushr is due.</p> }
        </section>
      }
    }

    @if (data && view === 'farms') {
      <section class="co-card"><div class="co-scroll"><table>
        <tr><th>Farm</th><th class="num">Income</th><th class="num">Costs</th><th class="num">Profit</th></tr>
        @for (u of data.farms; track u.unitId) {
          <tr><td>{{ u.name }}</td><td class="num">{{ rupees(u.incomePaisa) }}</td><td class="num">{{ rupees(u.costPaisa) }}</td><td class="num">{{ rupees(u.profitPaisa) }}</td></tr>
        }
        <tr><td>Office (no farm)</td><td class="num">{{ rupees(data.office.incomePaisa) }}</td><td class="num">{{ rupees(data.office.costPaisa) }}</td><td class="num">{{ rupees(data.office.profitPaisa) }}</td></tr>
        <tr class="co-total"><td>Whole company</td><td class="num">{{ rupees(data.total.incomePaisa) }}</td><td class="num">{{ rupees(data.total.costPaisa) }}</td><td class="num">{{ rupees(data.total.profitPaisa) }}</td></tr>
      </table></div>
        <p class="co-note">Product sales to outside buyers belong to the office.</p>
      </section>
    }

    @if (data && view === 'stock') {
      <section class="co-card"><h2>Products</h2><div class="co-scroll"><table>
        <tr><th>Product</th><th class="num">Quantity</th>@if (data.totalPaisa !== undefined) { <th class="num">Cost</th> }</tr>
        @for (p of data.products; track p.productId) {
          <tr><td>{{ p.name }}</td><td class="num">{{ stockText(p) }}</td>@if (data.totalPaisa !== undefined) { <td class="num">{{ rupees(p.costPaisa) }}</td> }</tr>
        } @empty { <tr><td colspan="3">No stock on this date.</td></tr> }
        @if (data.totalPaisa !== undefined) { <tr class="co-total"><td>Total</td><td></td><td class="num">{{ rupees(data.totalPaisa) }}</td></tr> }
      </table></div></section>
      <section class="co-card"><h2>Eggs</h2><div class="co-scroll"><table>
        <tr><th>Type</th><th class="num">Eggs</th></tr>
        @for (g of grades; track g.key) { <tr><td>{{ g.label }}</td><td class="num">{{ data.eggs[g.key] }}</td></tr> }
      </table></div><p class="co-note">Eggs have no cost here: how to cost them is not agreed.</p></section>
    }

    @if (data && view === 'owed') {
      <div class="co-figures">
        <div class="co-figure"><span>Others owe us</span><strong>{{ rupees(data.theyOweUsPaisa) }}</strong></div>
        <div class="co-figure"><span>We owe others</span><strong>{{ rupees(data.weOweThemPaisa) }}</strong></div>
      </div>
      <section class="co-card"><div class="co-scroll"><table>
        <tr><th>Name</th><th>Type</th><th>Phone</th><th class="num">Others owe us</th><th class="num">We owe others</th></tr>
        @for (a of data.accounts; track a.accountId) {
          <tr><td>{{ a.name }}</td><td>{{ kindLabel(a.kind) }}</td><td>{{ a.phone }}</td>
            <td class="num">{{ a.balancePaisa > 0 ? rupees(a.balancePaisa) : '' }}</td><td class="num">{{ a.balancePaisa < 0 ? rupees(-a.balancePaisa) : '' }}</td></tr>
        } @empty { <tr><td colspan="5">Nothing is owed on this date.</td></tr> }
      </table></div></section>
    }

    @if (data && view === 'cash-book') {
      <div class="co-figures">
        <div class="co-figure"><span>Opening balance</span><strong>{{ rupees(data.openingPaisa) }}</strong></div>
        <div class="co-figure"><span>Closing balance</span><strong>{{ rupees(data.closingPaisa) }}</strong></div>
      </div>
      <section class="co-card"><div class="co-scroll"><table>
        <tr><th>Account</th><th class="num">Opening balance</th><th class="num">Closing balance</th></tr>
        @for (p of data.closing; track p.bankAccountId; let i = $index) {
          <tr><td>{{ p.name }}</td><td class="num">{{ rupees(data.opening[i].paisa) }}</td><td class="num">{{ rupees(p.paisa) }}</td></tr>
        }
      </table></div></section>
      @for (day of data.days; track day.date) {
        <section class="co-card"><h2>{{ day.date }}</h2><div class="co-scroll"><table>
          <tr><th>Entry</th><th>Details</th><th>Account</th><th class="num">Money in</th><th class="num">Money out</th></tr>
          @for (e of day.entries; track $index) {
            <tr><td>{{ docName(e) }} <span>{{ kindName(e.kind) }}</span></td><td>{{ details(e) }}</td><td>{{ placeName(e.bankAccountId) }}</td>
              <td class="num">{{ e.amountPaisa > 0 ? rupees(e.amountPaisa) : '' }}</td><td class="num">{{ e.amountPaisa < 0 ? rupees(-e.amountPaisa) : '' }}</td></tr>
          }
        </table></div>
          <div class="co-scroll"><table><tr><th>Opening balance</th><th class="num">Money in</th><th class="num">Money out</th><th class="num">Moved between own accounts</th><th class="num">Closing balance</th></tr>
            <tr><td>{{ rupees(day.openingPaisa) }}</td><td class="num">{{ rupees(day.inPaisa) }}</td><td class="num">{{ rupees(day.outPaisa) }}</td>
              <td class="num">{{ rupees(day.movedPaisa) }}</td><td class="num">{{ rupees(day.closingPaisa) }}</td></tr></table></div>
        </section>
      } @empty { <p class="co-note">No money moved in these dates.</p> }
    }
  `,
})
export class ReportsComponent extends CompanyScreen implements OnInit {
  readonly grades = EGG_GRADES;
  shownViews: typeof VIEWS = [];
  view: View = 'profit';
  from = '';
  to = '';
  asOf = '';
  data: any = null;
  detail: any = null;
  private picked: { type: string; id: number } | null = null;
  ushrRate = '5';
  private ushrRequest = '';

  get current() { return VIEWS.find(v => v.key === this.view); }

  ngOnInit() {
    this.shownViews = VIEWS.filter(v => this.can(v.needs));
    this.view = this.shownViews[0]?.key ?? 'profit';
    this.from = this.today.slice(0, 8) + '01';
    this.to = this.asOf = this.today;
    return this.refresh();
  }
  choose(view: View) {
    this.view = view; this.data = this.detail = this.picked = this.voiding = null;
    return this.refresh();
  }
  refresh() { return this.shownViews.length ? this.run(() => this.reload()) : undefined; }

  reload = async () => {
    this.data = this.detail = null;
    const range = `?from=${this.from}&to=${this.to}`;
    if (this.current?.dates === 'range') this.require(this.from && this.to, 'Choose both dates.');
    if (this.current?.dates === 'asOf') this.require(this.asOf, 'Choose the date.');
    const path = this.view === 'groups' ? '/reports/groups' : this.current?.dates === 'asOf'
      ? `/reports/${this.view}?asOf=${this.asOf}` : `/reports/${this.view}${range}`;
    this.data = await this.api.get(path);
    if (this.view === 'groups' && this.picked) await this.loadDetail();
  };
  private async loadDetail() {
    this.detail = await this.api.get(`/reports/group?${this.picked!.type}Id=${this.picked!.id}`);
    this.ushrRequest = this.newId();
  }
  openGroup(group: any) {
    this.picked = { type: group.type, id: group.id }; this.ushrRate = '5';
    return this.run(() => this.loadDetail());
  }
  closeGroup() { this.picked = this.detail = this.voiding = null; this.render(); }
  saveUshr() {
    return this.run(async () => {
      this.require(String(this.ushrRate).trim(), 'Enter the ushr rate.');
      await this.api.post('/reports/ushr', { flockId: this.picked!.id, ratePercent: String(this.ushrRate).trim(),
        expectedProfitPaisa: this.detail.report.profitPaisa, requestId: this.ushrRequest });
      await this.loadDetail();
    }, 'Ushr saved.');
  }

  // ── Rows used both on screen and on paper ────────────────
  lineRows(report: any, keys = LINE_LABELS.map(l => l[0])): Row[] {
    const part = (income: boolean) => LINE_LABELS.filter(([key]) => INCOME_KEYS.includes(key) === income && keys.includes(key))
      .map(([key, label]) => ({ label, value: this.rupees(report.lines[key]) }));
    return [...part(true), { label: 'Total income', value: this.rupees(report.incomePaisa), strong: true },
      ...part(false), { label: 'Total costs', value: this.rupees(report.costPaisa), strong: true },
      { label: report.profitPaisa < 0 ? 'Loss' : 'Profit', value: this.rupees(report.profitPaisa), strong: true }];
  }
  productRows(p: any): Row[] {
    return [{ label: 'Sales, less returns', value: this.rupees(p.valuePaisa) }, { label: 'Their cost', value: this.rupees(p.costPaisa) },
      { label: 'Profit on all sales', value: this.rupees(p.profitPaisa) }, { label: 'Still unpaid', value: this.rupees(p.unpaidPaisa) },
      { label: 'Profit on money received', value: this.rupees(p.profitOnReceivedPaisa) }];
  }
  groupRows(report: any): Row[] {
    // A flock cannot have egg or hen sales and a batch cannot have bird sales.
    const never = ['productSales', 'productCost', ...(report.type === 'flock' ? ['eggSales', 'henSales'] : ['birdSales', 'chicksCost'])];
    const keys = LINE_LABELS.map(l => l[0]).filter(k => !never.includes(k) || report.lines[k] !== 0);
    return [...this.lineRows(report, keys), { label: 'Still unpaid', value: this.rupees(report.unpaidPaisa) },
      { label: 'Profit on money received', value: this.rupees(report.profitOnReceivedPaisa) }];
  }
  ushrRows(ushr: any): Row[] {
    const a = ushr.assessment;
    return [{ label: 'Saved on', value: a.date }, { label: 'Profit used', value: this.rupees(a.profitPaisa) },
      { label: 'Rate (percent)', value: this.milli(a.rateMilli) }, { label: 'Ushr amount', value: this.rupees(a.amountPaisa) },
      { label: 'Paid', value: this.rupees(ushr.paidPaisa) }, { label: 'Still due', value: this.rupees(ushr.duePaisa) },
      ...(ushr.paidPaisa > a.amountPaisa ? [{ label: 'Paid more than the saved amount', value: this.rupees(ushr.paidPaisa - a.amountPaisa) }] : [])];
  }
  warning(code: string) { return WARNINGS[code] ?? code; }
  kindLabel(kind: string) { return KIND_LABELS[kind] ?? kind; }
  placeName(id: number | null) { return this.data.closing.find((p: any) => p.bankAccountId === id)?.name ?? ''; }
  details(entry: any) { return [entry.party, entry.note].filter(Boolean).join(' — '); }
  stockText(p: any) {
    const loose = p.looseMilli ? `${this.milli(p.looseMilli)} ${p.baseUnit}` : '';
    return [p.whole || !loose ? `${p.whole} ${p.unitName}` : '', loose].filter(Boolean).join(' + ');
  }

  // ── Printing ─────────────────────────────────────────────
  print() { printDocument(this.printable()); }
  printable(): PrintDoc {
    const d = this.data, money = (v: number) => this.rupees(v);
    const period: [string, string][] = this.current?.dates === 'asOf' ? [['On date', this.asOf]]
      : this.current?.dates === 'range' ? [['From', this.from], ['To', this.to]] : [];
    const page = (title: string, columns: string[], rows: string[][], totals: [string, string][] = [], footer = ''): PrintDoc =>
      ({ business: this.businessName, title, facts: [...period, ['Printed on', this.today]], columns, rows, totals, footer });
    const pairs = (rows: Row[]) => rows.map(r => [r.label, r.value]);
    switch (this.view) {
      case 'profit':
        return page('Company profit', ['Line', 'Amount'], pairs(this.lineRows(d.report)),
          [['Still unpaid by buyers', money(d.report.unpaidPaisa)], ['Product sales: profit on all sales', money(d.report.products.profitPaisa)],
            ['Product sales: profit on money received', money(d.report.products.profitOnReceivedPaisa)]],
          'Profit counts all sales, paid or not. Eggs have no cost of their own.');
      case 'groups': {
        if (!this.detail) {
          return page('Flock and batch profit', ['Name', 'Farm', 'State', 'Income', 'Costs', 'Profit', 'Still unpaid'],
            d.groups.map((g: any) => [g.name, g.farm ?? '', g.status === 'active' ? 'Open' : 'Closed', money(g.incomePaisa),
              money(g.costPaisa), money(g.profitPaisa), money(g.unpaidPaisa)]));
        }
        const r = this.detail.report, ushr = this.detail.ushr?.assessment ? pairs(this.ushrRows(this.detail.ushr)) : [];
        return { ...page('Flock and batch profit', ['Line', 'Amount'], [...pairs(this.groupRows(r)), ...ushr], [],
          r.warnings.map((w: string) => this.warning(w)).join(' ')),
          facts: [['Name', r.name], ['Farm', r.farm ?? ''], ['Start date', r.startDate], ['State', r.status === 'active' ? 'Open' : 'Closed'], ['Printed on', this.today]] };
      }
      case 'farms':
        return page('Farm summary', ['Farm', 'Income', 'Costs', 'Profit'],
          [...d.farms, { ...d.office, name: 'Office (no farm)' }, { ...d.total, name: 'Whole company' }]
            .map((u: any) => [u.name, money(u.incomePaisa), money(u.costPaisa), money(u.profitPaisa)]));
      case 'stock': {
        const costs = d.totalPaisa !== undefined;
        return page('Stock report', ['Product', 'Quantity', ...(costs ? ['Cost'] : [])],
          [...d.products.map((p: any) => [p.name, this.stockText(p), ...(costs ? [money(p.costPaisa)] : [])]),
            ...this.grades.map(g => [`Eggs: ${g.label}`, String(d.eggs[g.key]), ...(costs ? [''] : [])])],
          costs ? [['Total stock cost', money(d.totalPaisa)]] : [], 'Eggs have no cost here.');
      }
      case 'owed':
        return page('Amounts owed', ['Name', 'Type', 'Others owe us', 'We owe others'],
          d.accounts.map((a: any) => [a.name, this.kindLabel(a.kind), a.balancePaisa > 0 ? money(a.balancePaisa) : '',
            a.balancePaisa < 0 ? money(-a.balancePaisa) : '']),
          [['Others owe us', money(d.theyOweUsPaisa)], ['We owe others', money(d.weOweThemPaisa)]]);
      default:
        return page('Daily cash book', ['Date', 'Number', 'Entry', 'Details', 'Account', 'Money in', 'Money out', 'Balance'],
          d.days.flatMap((day: any) => [
            [day.date, '', 'Opening balance', '', '', '', '', money(day.openingPaisa)],
            ...day.entries.map((e: any) => [day.date, this.docName(e), this.kindName(e.kind), this.details(e), this.placeName(e.bankAccountId),
              e.amountPaisa > 0 ? money(e.amountPaisa) : '', e.amountPaisa < 0 ? money(-e.amountPaisa) : '', '']),
            [day.date, '', 'Closing balance', '', '', '', '', money(day.closingPaisa)]]),
          [['Opening balance', money(d.openingPaisa)], ['Closing balance', money(d.closingPaisa)],
            ...d.closing.map((p: any) => [p.name, money(p.paisa)] as [string, string])]);
    }
  }
}

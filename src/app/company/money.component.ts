import { Component, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CompanyScreen } from './company-screen';
import { MessagesComponent } from './messages.component';
import { toPaisa } from './company-api';
import { printDocument } from './company-print';

const TYPES = [
  { key: 'receipt', label: 'Receive voucher', needs: ['money.receive'] },
  { key: 'payment', label: 'Payment voucher', needs: ['money.pay'] },
  { key: 'transfer', label: 'Bank transfer', needs: ['money.transfer'] },
  { key: 'broker_to_supplier', label: 'Broker paid supplier', needs: ['money.receive', 'money.pay'] },
  { key: 'owner_cash_in', label: 'Owner added money', needs: ['money.opening'] },
  { key: 'opening_cash', label: 'Opening cash', needs: ['money.opening'] },
  { key: 'opening_bank', label: 'Opening bank balance', needs: ['money.opening'] },
  { key: 'opening_account', label: 'Opening account balance', needs: ['money.opening'] },
];

@Component({
  selector: 'co-money',
  standalone: true,
  imports: [FormsModule, MessagesComponent],
  template: `
    @if (figures) {
      <div class="co-figures">
        <div class="co-figure"><span>Cash</span><strong>{{ rupees(figures.cashPaisa) }}</strong></div>
        @for (b of figures.banks; track b.bankAccountId) {
          <div class="co-figure"><span>{{ b.name }}</span><strong>{{ rupees(b.balancePaisa) }}</strong></div>
        }
        <div class="co-figure"><span>Cash and bank together</span><strong>{{ rupees(figures.totalPaisa) }}</strong></div>
      </div>
    }
    <co-messages [screen]="this" (confirm)="confirmVoid(reload)" />

    @if (types.length) {
      <section class="co-card">
        <h2>New money entry</h2>
        <div class="co-grid">
          <label>Type of entry
            <select [(ngModel)]="form.type" name="type" (ngModelChange)="reset($event)">
              @for (t of types; track t.key) { <option [value]="t.key">{{ t.label }}</option> }
            </select></label>
          <label>Date<input type="date" [(ngModel)]="form.date" name="date" [max]="today"></label>
          <label>Amount in rupees<input [(ngModel)]="form.amount" name="amount" inputmode="decimal" autocomplete="off"></label>

          @if (is('receipt', 'payment', 'opening_account')) {
            <label>Account
              <select [(ngModel)]="form.accountId" name="accountId" (ngModelChange)="loadBills($event, 'bills')">
                <option [ngValue]="null">Select account</option>
                @for (a of lookups.accounts; track a.accountId) { <option [ngValue]="a.accountId">{{ a.name }} ({{ a.kind }})</option> }
              </select></label>
          }
          @if (is('opening_account')) {
            <label>Who owes
              <select [(ngModel)]="form.direction" name="direction">
                <option value="">Select</option><option value="they_owe_us">They owe us</option><option value="we_owe_them">We owe them</option>
              </select></label>
          }
          @if (is('broker_to_supplier')) {
            <label>Broker
              <select [(ngModel)]="form.brokerId" name="brokerId" (ngModelChange)="loadBills($event, 'bills')">
                <option [ngValue]="null">Select broker</option>
                @for (a of accountsOf('broker'); track a.accountId) { <option [ngValue]="a.accountId">{{ a.name }}</option> }
              </select></label>
            <label>Supplier
              <select [(ngModel)]="form.supplierId" name="supplierId" (ngModelChange)="loadBills($event, 'supplierBills')">
                <option [ngValue]="null">Select supplier</option>
                @for (a of accountsOf('supplier'); track a.accountId) { <option [ngValue]="a.accountId">{{ a.name }}</option> }
              </select></label>
          }
          @if (is('receipt', 'payment', 'broker_to_supplier') && bills.length) {
            <label>{{ is('broker_to_supplier') ? 'Broker bill (optional)' : 'Bill (optional)' }}
              <select [(ngModel)]="form.billId" name="billId"><option [ngValue]="null">Oldest first</option>
                @for (b of bills; track b.docId) { <option [ngValue]="b.docId">{{ billText(b) }}</option> }
              </select></label>
          }
          @if (is('broker_to_supplier') && supplierBills.length) {
            <label>Supplier bill (optional)
              <select [(ngModel)]="form.supplierBillId" name="supplierBillId"><option [ngValue]="null">Oldest first</option>
                @for (b of supplierBills; track b.docId) { <option [ngValue]="b.docId">{{ billText(b) }}</option> }
              </select></label>
          }
          @if (is('payment', 'transfer')) {
            <label>Paid from
              <select [(ngModel)]="form.from" name="from"><option value="">Select</option><option value="cash">Cash</option>
                @for (b of lookups.bankAccounts; track b.bankAccountId) { <option [value]="'bank:' + b.bankAccountId">{{ b.name }}</option> }
              </select></label>
          }
          @if (is('receipt', 'transfer', 'owner_cash_in')) {
            <label>Received into
              <select [(ngModel)]="form.to" name="to"><option value="">Select</option><option value="cash">Cash</option>
                @for (b of lookups.bankAccounts; track b.bankAccountId) { <option [value]="'bank:' + b.bankAccountId">{{ b.name }}</option> }
              </select></label>
          }
          @if (is('opening_bank')) {
            <label>Bank account
              <select [(ngModel)]="form.bankAccountId" name="bankAccountId"><option [ngValue]="null">Select bank account</option>
                @for (b of lookups.bankAccounts; track b.bankAccountId) { <option [ngValue]="b.bankAccountId">{{ b.name }}</option> }
              </select></label>
          }
          @if (is('receipt', 'payment', 'broker_to_supplier')) {
            <label>For farm (optional)
              <select [(ngModel)]="form.unitId" name="unitId" (ngModelChange)="form.group = ''">
                <option [ngValue]="null">Office (no farm)</option>
                @for (u of lookups.farms; track u.unitId) { <option [ngValue]="u.unitId">{{ u.name }}</option> }
              </select></label>
            @if (form.unitId) {
              <label>Flock or batch (optional)
                <select [(ngModel)]="form.group" name="group"><option value="">Whole farm</option>
                  @for (f of flocksOf(form.unitId); track f.flockId) { <option [value]="'flock:' + f.flockId">{{ f.name }}</option> }
                  @for (b of batchesOf(form.unitId); track b.batchId) { <option [value]="'batch:' + b.batchId">{{ b.name }}</option> }
                </select></label>
            }
          }
          <label>Note<input [(ngModel)]="form.note" name="note" maxlength="500"></label>
        </div>
        <div class="co-row"><button type="button" class="co-primary" [disabled]="busy" (click)="save()">Save entry</button></div>
      </section>
    }

    @if (can('banks.manage')) {
      <section class="co-card">
        <h2>Add bank account</h2>
        <div class="co-grid">
          <label>Account name<input [(ngModel)]="bank.name" name="bankAccountName" maxlength="120"></label>
          <label>Bank<input [(ngModel)]="bank.bankName" name="bankName" maxlength="120"></label>
          <label>Account number<input [(ngModel)]="bank.accountNumber" name="accountNumber" maxlength="60"></label>
          <button type="button" [disabled]="busy" (click)="addBank()">Add bank account</button>
        </div>
      </section>
    }

    @if (can('money.view')) {
      <section class="co-card">
        <h2>Daily cash and bank book</h2>
        <div class="co-grid">
          <label>Cash or bank
            <select [(ngModel)]="book.place" name="bookPlace"><option value="cash">Cash</option>
              @for (b of lookups.bankAccounts; track b.bankAccountId) { <option [value]="'bank:' + b.bankAccountId">{{ b.name }}</option> }
            </select></label>
          <label>From<input type="date" [(ngModel)]="book.from" name="bookFrom"></label>
          <label>To<input type="date" [(ngModel)]="book.to" name="bookTo"></label>
          <button type="button" (click)="showBook()">Show</button>
        </div>
        @if (bookResult; as r) {
          <div class="co-scroll"><table>
            <tr><th>Date</th><th>Entry</th><th>Note</th><th class="num">In</th><th class="num">Out</th><th class="num">Balance</th></tr>
            <tr><td></td><td>Opening balance</td><td></td><td></td><td></td><td class="num">{{ rupees(r.openingPaisa) }}</td></tr>
            @for (e of r.entries; track $index) {
              <tr><td>{{ e.date }}</td><td>{{ kindName(e.kind) }}</td><td>{{ e.note }}</td>
                <td class="num">{{ e.amountPaisa > 0 ? rupees(e.amountPaisa) : '' }}</td>
                <td class="num">{{ e.amountPaisa < 0 ? rupees(-e.amountPaisa) : '' }}</td>
                <td class="num">{{ rupees(e.balancePaisa) }}</td></tr>
            }
          </table></div>
          <div class="co-row"><button type="button" (click)="printBook()">Print</button></div>
        }
      </section>

      <section class="co-card">
        <h2>Recent entries</h2>
        <div class="co-scroll"><table>
          <tr><th>Date</th><th>Entry</th><th>Account</th><th>Farm</th><th>Note</th><th class="num">Amount</th><th></th></tr>
          @for (d of documents; track d.docId) {
            <tr [class.void]="d.voidedAt"><td>{{ d.date }}</td><td><span>{{ kindName(d.kind) }}</span> {{ docName(d) }}</td>
              <td>{{ names(d) }}</td><td>{{ tagText(d) }}</td><td>{{ d.voidReason || d.note }}</td>
              <td class="num">{{ rupees(d.amountPaisa) }}</td>
              <td>
                @if (!d.voidedAt && (d.kind === 'receipt' || d.kind === 'payment')) {
                  <button type="button" (click)="printVoucher(d)">Print</button>
                }
                @if (!d.voidedAt && can('money.void') && isMoney(d.kind)) {
                  <button type="button" class="co-danger" (click)="askVoid('/documents/' + d.docId + '/void', docName(d))">Void</button>
                }
              </td></tr>
          } @empty { <tr><td colspan="7">No entries yet.</td></tr> }
        </table></div>
        @if (more) { <div class="co-row"><button type="button" (click)="older()">Show older</button></div> }
        <p class="co-note">To correct an entry, void it with a reason and enter it again. Purchases and sales are voided on their own screens.</p>
      </section>
    }
  `,
})
export class MoneyComponent extends CompanyScreen implements OnInit {
  types: typeof TYPES = [];
  figures: any = null;
  documents: any[] = [];
  more = false;
  bills: any[] = [];
  supplierBills: any[] = [];
  form: any = {};
  bank = { name: '', bankName: '', accountNumber: '' };
  book = { place: 'cash', from: '', to: '' };
  bookResult: any = null;

  ngOnInit() {
    this.types = TYPES.filter(t => t.needs.every(n => this.can(n)));
    this.reset(this.types[0]?.key ?? 'receipt');
    this.book.to = this.today; this.book.from = this.today.slice(0, 8) + '01';
    return this.run(this.reload);
  }

  reset(type: string) {
    this.form = { type, date: this.today, amount: '', accountId: null, brokerId: null, supplierId: null, direction: '', from: '', to: '',
      bankAccountId: null, billId: null, supplierBillId: null, unitId: null, group: '', note: '', requestId: this.newId() };
    this.bills = []; this.supplierBills = [];
  }
  is(...types: string[]) { return types.includes(this.form.type); }
  isMoney(kind: string) {
    return TYPES.some(t => t.key === kind) || ['expense', 'other_income', 'wage', 'personal_expense', 'ushr_payment',
      'asset_purchase', 'asset_opening', 'asset_sale'].includes(kind);
  }
  billText(b: any) { return `${b.date} ${this.kindName(b.kind)} ${this.docName(b)} — ${this.rupees(b.openPaisa)}`; }
  names(d: any) { return d.accounts.map((a: any) => a.name).join(' → '); }

  reload = async () => {
    await this.loadLookups();
    if (this.can('money.view')) {
      this.figures = await this.api.get('/balances');
      const r = await this.api.get('/documents');
      this.documents = r.documents; this.more = r.more;
      this.bookResult = null;
    }
  };
  older() {
    return this.run(async () => {
      const r = await this.api.get('/documents?before=' + this.documents[this.documents.length - 1].docId);
      this.documents = [...this.documents, ...r.documents]; this.more = r.more;
    });
  }

  /** Open bills of the chosen account that this entry could settle. */
  async loadBills(accountId: number | null, target: 'bills' | 'supplierBills') {
    this[target] = [];
    if (target === 'bills') this.form.billId = null; else this.form.supplierBillId = null;
    if (!accountId || !this.can('accounts.view')) return;
    // A receipt pays what they owe us (positive); a payment pays what we owe (negative).
    const sign = this.is('payment') || target === 'supplierBills' ? -1 : 1;
    try {
      const s = await this.api.get('/accounts/' + accountId);
      this[target] = s.entries.filter((e: any) => e.openPaisa > 0 && Math.sign(e.amountPaisa) === sign);
    } catch (e: any) { this.error = e.message; }
    this.render();
  }

  private body() {
    const f = this.form;
    const body: any = { kind: f.type, date: this.require(f.date, 'Choose the date.'),
      amountPaisa: this.require(toPaisa(f.amount), 'Enter an amount above zero, with up to 2 decimal places.'),
      note: f.note, requestId: f.requestId };
    const tags = () => {
      if (!f.unitId) return;
      const [type, id] = f.group.split(':');
      body.tags = { unitId: f.unitId, ...(type === 'flock' ? { flockId: Number(id) } : {}), ...(type === 'batch' ? { batchId: Number(id) } : {}) };
    };
    switch (f.type) {
      case 'receipt': case 'payment':
        body.accountId = this.require(f.accountId, 'Choose the account.');
        if (f.type === 'receipt') body.to = this.side(f.to, 'received into'); else body.from = this.side(f.from, 'paid from');
        if (f.billId) body.settlesDocId = f.billId;
        tags(); break;
      case 'transfer': body.from = this.side(f.from, 'from'); body.to = this.side(f.to, 'to'); break;
      case 'broker_to_supplier':
        body.brokerId = this.require(f.brokerId, 'Choose the broker.');
        body.supplierId = this.require(f.supplierId, 'Choose the supplier.');
        if (f.billId) body.brokerSettlesDocId = f.billId;
        if (f.supplierBillId) body.supplierSettlesDocId = f.supplierBillId;
        tags(); break;
      case 'owner_cash_in': body.to = this.side(f.to, 'received into'); break;
      case 'opening_bank': body.bankAccountId = this.require(f.bankAccountId, 'Choose the bank account.'); break;
      case 'opening_account':
        body.accountId = this.require(f.accountId, 'Choose the account.');
        body.direction = this.require(f.direction, 'Choose who owes.');
        break;
    }
    return body;
  }

  save() {
    return this.run(async () => {
      await this.api.post('/documents', this.body());
      this.reset(this.form.type);
      await this.reload();
    }, 'Saved.');
  }
  addBank() {
    return this.run(async () => {
      this.require(this.bank.name.trim(), 'Enter the account name.');
      await this.api.post('/bank-accounts', this.bank);
      this.bank = { name: '', bankName: '', accountNumber: '' };
      await this.reload();
    }, 'Bank account added.');
  }

  showBook() {
    return this.run(async () => {
      const bankId = this.book.place === 'cash' ? '' : `&bankAccountId=${this.book.place.slice(5)}`;
      this.bookResult = await this.api.get(`/money-book?place=${bankId ? 'bank' : 'cash'}${bankId}&from=${this.book.from}&to=${this.book.to}`);
    });
  }
  printBook() {
    const r = this.bookResult;
    const name = this.book.place === 'cash' ? 'Cash'
      : this.lookups.bankAccounts.find((b: any) => 'bank:' + b.bankAccountId === this.book.place)?.name ?? 'Bank';
    printDocument({ business: this.businessName, title: 'Daily cash and bank book',
      facts: [['Account', name], ['From', this.book.from], ['To', this.book.to]],
      columns: ['Date', 'Entry', 'Note', 'In', 'Out', 'Balance'],
      rows: r.entries.map((e: any) => [e.date, this.kindName(e.kind), e.note, e.amountPaisa > 0 ? this.rupees(e.amountPaisa) : '',
        e.amountPaisa < 0 ? this.rupees(-e.amountPaisa) : '', this.rupees(e.balancePaisa)]),
      totals: [['Opening balance', this.rupees(r.openingPaisa)], ['Closing balance', this.rupees(r.closingPaisa)]] });
  }
  printVoucher(d: any) {
    const money = d.money[0];
    const place = money.place === 'cash' ? 'Cash'
      : this.lookups.bankAccounts.find((b: any) => b.bankAccountId === money.bankAccountId)?.name ?? 'Bank';
    printDocument({ business: this.businessName, title: this.kindName(d.kind),
      facts: [['Voucher number', this.docName(d)], ['Date', d.date], [d.kind === 'receipt' ? 'Received from' : 'Paid to', this.names(d)],
        [d.kind === 'receipt' ? 'Received into' : 'Paid from', place], ['Note', d.note]],
      totals: [['Amount', this.rupees(d.amountPaisa)]] });
  }
}

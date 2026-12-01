import { Component, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CompanyScreen } from './company-screen';
import { MessagesComponent } from './messages.component';
import { toPaisa } from './company-api';
import { printDocument } from './company-print';

/** `kind` is the document saved; `either` kinds are paid now or put on an account. */
const LISTS: Record<string, { kind: string; categoryType?: string; accounts?: string[]; either?: 'from' | 'to' }> = {
  expenses: { kind: 'expense', categoryType: 'expense', accounts: ['supplier', 'other'], either: 'from' },
  income: { kind: 'other_income', categoryType: 'income', accounts: ['customer', 'broker', 'other'], either: 'to' },
  wages: { kind: 'wage', accounts: ['worker'] },
  personal: { kind: 'personal_expense', categoryType: 'personal' },
  ushr: { kind: 'ushr_payment' },
};
const LOAN_ACTIONS = [
  { key: 'lend', label: 'We lend money', kind: 'payment', needs: 'money.pay' },
  { key: 'repaid', label: 'They repay us', kind: 'receipt', needs: 'money.receive' },
  { key: 'borrow', label: 'We borrow or hold money', kind: 'receipt', needs: 'money.receive' },
  { key: 'repay', label: 'We pay it back', kind: 'payment', needs: 'money.pay' },
  { key: 'old_given', label: 'Old loan we gave (no money now)', kind: 'opening_account', needs: 'money.opening' },
  { key: 'old_taken', label: 'Old loan we took (no money now)', kind: 'opening_account', needs: 'money.opening' },
];

@Component({
  selector: 'co-other-money',
  standalone: true,
  imports: [FormsModule, MessagesComponent],
  template: `
    <div class="co-sub">
      @for (v of views; track v.key) { <button type="button" [class.on]="view === v.key" (click)="choose(v.key)">{{ v.label }}</button> }
    </div>
    <co-messages [screen]="this" (confirm)="confirmVoid(reload)" />

    @if (list; as spec) {
      @if (view === 'wages') { <p class="co-note">A wage adds to what we owe the worker and to expenses. Paying it is a payment voucher on the Money screen. An advance is a payment made before the wage.</p> }
      @if (view === 'personal') { <p class="co-note">Personal expenses are not business expenses. People who can see all money also see these payments in the cash book.</p> }
      @if (view === 'ushr') { <p class="co-note">Ushr is not a business expense. The amount due is not calculated yet; it will use flock profit, which comes with reports.</p> }
      <section class="co-card">
        <div class="co-grid">
          <label>Date<input type="date" [(ngModel)]="form.date" name="date" [max]="today"></label>
          <label>Amount in rupees<input [(ngModel)]="form.amount" name="amount" inputmode="decimal" autocomplete="off"></label>
          @if (spec.categoryType) {
            <label>Category<select [(ngModel)]="form.categoryId" name="category"><option [ngValue]="null">Select category</option>
              @for (c of categoriesOf(spec.categoryType); track c.categoryId) { <option [ngValue]="c.categoryId">{{ c.name }}</option> }
            </select></label>
          }
          @if (spec.either) {
            <label>{{ spec.either === 'from' ? 'Paid how' : 'Received how' }}
              <select [(ngModel)]="form.how" name="how">
                <option value="">Select</option><option value="cash">Cash</option>
                @for (b of lookups.bankAccounts; track b.bankAccountId) { <option [value]="'bank:' + b.bankAccountId">{{ b.name }}</option> }
                <option value="account">Not paid yet: put on an account</option>
              </select></label>
          }
          @if (view === 'wages' || (spec.either && form.how === 'account')) {
            <label>{{ view === 'wages' ? 'Worker' : 'Account' }}
              <select [(ngModel)]="form.accountId" name="account"><option [ngValue]="null">Select account</option>
                @for (a of accountsFor(spec); track a.accountId) { <option [ngValue]="a.accountId">{{ a.name }} ({{ a.kind }})</option> }
              </select></label>
          }
          @if (view === 'personal' || view === 'ushr') {
            <label>Paid from<select [(ngModel)]="form.how" name="paidFrom"><option value="">Select</option><option value="cash">Cash</option>
              @for (b of lookups.bankAccounts; track b.bankAccountId) { <option [value]="'bank:' + b.bankAccountId">{{ b.name }}</option> }
            </select></label>
          }
          @if (view !== 'personal') {
            <label>{{ view === 'ushr' ? 'Farm' : 'For farm (optional)' }}
              <select [(ngModel)]="form.unitId" name="unit" (ngModelChange)="form.group = ''">
                <option [ngValue]="null">{{ view === 'ushr' ? 'Select farm' : 'Office (no farm)' }}</option>
                @for (u of lookups.farms; track u.unitId) { <option [ngValue]="u.unitId">{{ u.name }}</option> }
              </select></label>
            @if (form.unitId) {
              <label>{{ view === 'ushr' ? 'Flock' : 'Flock or batch (optional)' }}
                <select [(ngModel)]="form.group" name="group"><option value="">{{ view === 'ushr' ? 'Select flock' : 'Whole farm' }}</option>
                  @for (f of flocksOf(form.unitId); track f.flockId) { <option [value]="'flock:' + f.flockId">{{ f.name }}</option> }
                  @if (view !== 'ushr') { @for (b of batchesOf(form.unitId); track b.batchId) { <option [value]="'batch:' + b.batchId">{{ b.name }}</option> } }
                </select></label>
            }
          }
          <label>Description<input [(ngModel)]="form.note" name="note" maxlength="500"></label>
        </div>
        <div class="co-row"><button type="button" class="co-primary" [disabled]="busy" (click)="saveEntry()">Save entry</button></div>
        @if (spec.categoryType) {
          <h3>Categories</h3>
          <div class="co-grid"><label>New category name<input [(ngModel)]="categoryName" name="categoryName" maxlength="80"></label>
            <button type="button" [disabled]="busy" (click)="addCategory(spec.categoryType)">Add category</button></div>
        }
      </section>
      <section class="co-card">
        <div class="co-grid">
          <label>From<input type="date" [(ngModel)]="from" name="from"></label>
          <label>To<input type="date" [(ngModel)]="to" name="to"></label>
          <button type="button" (click)="refresh()">Show</button>
          <button type="button" (click)="printList()">Print</button>
        </div>
        <p class="co-total"><span>Total</span> {{ rupees(totalPaisa) }}</p>
        <div class="co-scroll"><table>
          <tr><th>Date</th><th>Entry</th><th>Category or account</th><th>Paid with</th><th>Farm</th><th>Description</th><th class="num">Amount</th><th></th></tr>
          @for (e of entries; track e.docId) {
            <tr><td>{{ e.date }}</td><td>{{ docName(e) }}</td><td>{{ who(e) }}</td><td>{{ e.paidWith }}</td><td>{{ tagText(e) }}</td><td>{{ e.note }}</td>
              <td class="num">{{ rupees(e.amountPaisa) }}</td>
              <td>@if (can('money.void')) { <button type="button" class="co-danger" (click)="askVoid('/documents/' + e.docId + '/void', docName(e))">Void</button> }</td></tr>
          } @empty { <tr><td colspan="8">No entries in these dates.</td></tr> }
        </table></div>
      </section>
    }

    @if (view === 'loans') {
      <p class="co-note">Lending, borrowing and repaying are never income or expense. Add a loan person under Accounts, Loan accounts.</p>
      <section class="co-card">
        <div class="co-grid">
          <label>What happened<select [(ngModel)]="form.action" name="action">
            @for (a of loanActions; track a.key) { <option [value]="a.key">{{ a.label }}</option> }</select></label>
          <label>Loan account<select [(ngModel)]="form.accountId" name="loanAccount"><option [ngValue]="null">Select account</option>
            @for (a of accountsOf('loan'); track a.accountId) { <option [ngValue]="a.accountId">{{ a.name }}</option> }</select></label>
          <label>Date<input type="date" [(ngModel)]="form.date" name="loanDate" [max]="today"></label>
          <label>Amount in rupees<input [(ngModel)]="form.amount" name="loanAmount" inputmode="decimal"></label>
          @if (!form.action?.startsWith('old_')) {
            <label>Cash or bank<select [(ngModel)]="form.how" name="loanHow"><option value="">Select</option><option value="cash">Cash</option>
              @for (b of lookups.bankAccounts; track b.bankAccountId) { <option [value]="'bank:' + b.bankAccountId">{{ b.name }}</option> }</select></label>
          }
          <label>Description<input [(ngModel)]="form.note" name="loanNote" maxlength="500"></label>
        </div>
        <div class="co-row"><button type="button" class="co-primary" [disabled]="busy" (click)="saveLoan()">Save entry</button></div>
      </section>
      @if (can('accounts.view')) {
        <section class="co-card"><div class="co-scroll"><table><tr><th>Name</th><th>Who owes</th><th class="num">Balance</th></tr>
          @for (a of loans; track a.accountId) { <tr><td>{{ a.name }}</td><td>{{ owes(a.balancePaisa) }}</td><td class="num">{{ rupees(abs(a.balancePaisa)) }}</td></tr> }
          @empty { <tr><td colspan="3">No loan accounts yet.</td></tr> }
        </table></div></section>
      }
    }

    @if (view === 'assets') {
      <section class="co-card">
        <h2>New asset</h2>
        <div class="co-grid"><label>Asset name<input [(ngModel)]="assetForm.name" name="assetName" maxlength="120"></label>
          <label>Notes<input [(ngModel)]="assetForm.notes" name="assetNotes" maxlength="500"></label>
          <button type="button" [disabled]="busy" (click)="addAsset()">Add asset</button></div>
      </section>
      <section class="co-card">
        <h2>Cost or sale of an asset</h2>
        <p class="co-note">Buying and selling an asset is not an expense or income. Selling one settles nothing automatically: what is still owed for it stays owed.</p>
        <div class="co-grid">
          <label>What happened<select [(ngModel)]="form.kind" name="assetKind" (ngModelChange)="form.how = ''; form.accountId = null">
            <option value="asset_purchase">We bought it</option><option value="asset_opening">We owned it before (no money now)</option><option value="asset_sale">We sold it</option></select></label>
          <label>Asset<select [(ngModel)]="form.assetId" name="assetId"><option [ngValue]="null">Select asset</option>
            @for (a of assets; track a.assetId) { <option [ngValue]="a.assetId">{{ a.name }} ({{ a.status }})</option> }</select></label>
          <label>Date<input type="date" [(ngModel)]="form.date" name="assetDate" [max]="today"></label>
          <label>Price in rupees<input [(ngModel)]="form.amount" name="assetAmount" inputmode="decimal"></label>
          @if (form.kind !== 'asset_opening') {
            <label>{{ form.kind === 'asset_sale' ? 'Received how' : 'Paid how' }}<select [(ngModel)]="form.how" name="assetHow">
              <option value="">Select</option><option value="cash">Cash</option>
              @for (b of lookups.bankAccounts; track b.bankAccountId) { <option [value]="'bank:' + b.bankAccountId">{{ b.name }}</option> }
              <option value="account">Not paid yet: put on an account</option></select></label>
          }
          @if (form.how === 'account') {
            <label>Account<select [(ngModel)]="form.accountId" name="assetAccount"><option [ngValue]="null">Select account</option>
              @for (a of assetAccounts(); track a.accountId) { <option [ngValue]="a.accountId">{{ a.name }} ({{ a.kind }})</option> }</select></label>
          }
          <label>Description<input [(ngModel)]="form.note" name="assetNote" maxlength="500"></label>
        </div>
        <div class="co-row"><button type="button" class="co-primary" [disabled]="busy" (click)="saveAsset()">Save entry</button></div>
      </section>
      <section class="co-card"><div class="co-scroll"><table>
        <tr><th>Asset</th><th>State</th><th class="num">Cost</th><th class="num">Sold for</th><th class="num">Gain or loss</th><th></th></tr>
        @for (a of assets; track a.assetId) {
          <tr><td>{{ a.name }}</td><td>{{ a.status }}</td><td class="num">{{ a.cost ? rupees(a.cost.amountPaisa) : '' }}</td>
            <td class="num">{{ a.sale ? rupees(a.sale.amountPaisa) : '' }}</td><td class="num">{{ a.gainPaisa === null ? '' : rupees(a.gainPaisa) }}</td>
            <td>@if (can('money.void') && (a.sale || a.cost); as allowed) {
              <button type="button" class="co-danger" (click)="voidAsset(a)">{{ a.sale ? 'Void the sale' : 'Void the cost' }}</button> }</td></tr>
        } @empty { <tr><td colspan="6">No assets yet.</td></tr> }
      </table></div></section>
    }

    @if (view === 'notes') {
      <p class="co-note">This is only a notebook. Nothing written here changes cash, bank, accounts, income, expenses or profit.</p>
      <section class="co-card">
        <h2>{{ noteForm.noteId ? 'Edit note' : 'New note' }}</h2>
        <div class="co-grid">
          <label>Name<input [(ngModel)]="noteForm.person" name="person" maxlength="120"></label>
          <label>Phone<input [(ngModel)]="noteForm.phone" name="notePhone" maxlength="40"></label>
          <label>Date<input type="date" [(ngModel)]="noteForm.date" name="noteDate" [max]="today"></label>
          <label>Amount in rupees<input [(ngModel)]="noteForm.amount" name="noteAmount" inputmode="decimal"></label>
          <label>Status<select [(ngModel)]="noteForm.status" name="noteStatus">
            <option value="outstanding">Outstanding</option><option value="recovered">Recovered</option><option value="written_off">Written off</option></select></label>
          <label>Notes<input [(ngModel)]="noteForm.notes" name="noteText" maxlength="500"></label>
        </div>
        <div class="co-row"><button type="button" class="co-primary" [disabled]="busy" (click)="saveNote()">Save note</button>
          @if (noteForm.noteId) { <button type="button" (click)="resetNote()">Cancel</button>
            <button type="button" [disabled]="busy" (click)="saveNote(true)">Put away</button> }</div>
      </section>
      <section class="co-card"><div class="co-scroll"><table>
        <tr><th>Date</th><th>Name</th><th class="num">Amount</th><th>Status</th><th>Notes</th><th></th></tr>
        @for (n of notes; track n.noteId) {
          <tr><td>{{ n.date }}</td><td>{{ n.person }}</td><td class="num">{{ rupees(n.amountPaisa) }}</td><td>{{ statusName(n.status) }}</td><td>{{ n.notes }}</td>
            <td><button type="button" (click)="editNote(n)">Edit</button></td></tr>
        } @empty { <tr><td colspan="6">No notes.</td></tr> }
      </table></div></section>
    }
  `,
})
export class OtherMoneyComponent extends CompanyScreen implements OnInit {
  views: { key: string; label: string }[] = [];
  view = '';
  loanActions: typeof LOAN_ACTIONS = [];
  form: any = {};
  from = '';
  to = '';
  entries: any[] = [];
  totalPaisa = 0;
  categoryName = '';
  loans: any[] = [];
  assets: any[] = [];
  assetForm = { name: '', notes: '' };
  notes: any[] = [];
  noteForm: any = {};

  get list() { return LISTS[this.view] ?? null; }

  ngOnInit() {
    this.loanActions = LOAN_ACTIONS.filter(a => this.can(a.needs));
    this.views = [
      { key: 'expenses', label: 'Expenses', show: this.can('expenses.manage') },
      { key: 'income', label: 'Other Income', show: this.can('income.manage') },
      { key: 'wages', label: 'Wages', show: this.can('wages.record') },
      { key: 'loans', label: 'Loans', show: this.loanActions.length > 0 && this.can('accounts.view') },
      { key: 'assets', label: 'Assets', show: this.can('assets.manage') },
      { key: 'personal', label: 'Personal Expenses', show: this.can('personal.manage') },
      { key: 'ushr', label: 'Ushr', show: this.can('personal.manage') },
      { key: 'notes', label: 'Debt Payment', show: this.can('notes.manage') },
    ].filter(v => v.show);
    this.to = this.today; this.from = this.today.slice(0, 8) + '01';
    return this.choose(this.views[0]?.key ?? '');
  }
  choose(view: string) {
    this.view = view; this.voiding = null; this.categoryName = '';
    this.resetForm(); this.resetNote();
    return this.run(this.reload);
  }
  resetForm(keep: any = {}) {
    this.form = { date: keep.date ?? this.today, amount: '', categoryId: null, how: '', accountId: null, unitId: null, group: '', note: '',
      action: keep.action ?? this.loanActions[0]?.key, kind: keep.kind ?? 'asset_purchase', assetId: null, requestId: this.newId() };
  }
  reload = async () => {
    await this.loadLookups();
    const spec = this.list;
    this.entries = []; this.totalPaisa = 0;
    if (spec) {
      const r = await this.api.get(`/entries?kind=${spec.kind}&from=${this.from}&to=${this.to}`);
      this.entries = r.entries; this.totalPaisa = r.totalPaisa;
    }
    if (this.view === 'loans') this.loans = (await this.api.get('/accounts?kind=loan')).accounts;
    if (this.view === 'assets') this.assets = (await this.api.get('/assets')).assets;
    if (this.view === 'notes') this.notes = (await this.api.get('/debt-notes')).notes;
  };
  refresh() { return this.run(this.reload); }

  categoriesOf(type: string) { return this.lookups.categories.filter((c: any) => c.type === type); }
  accountsFor(spec: { accounts?: string[] }) { return this.accountsOf(...(spec.accounts ?? [])); }
  assetAccounts() { return this.form.kind === 'asset_sale' ? this.accountsOf('customer', 'broker', 'other') : this.accountsOf('supplier', 'other'); }
  who(e: any) { return [e.category, e.accountName].filter(Boolean).join(' · '); }
  abs(value: number) { return Math.abs(value); }
  owes(value: number) { return value > 0 ? 'They owe us' : value < 0 ? 'We owe them' : 'Nothing owed'; }
  statusName(status: string) { return status === 'written_off' ? 'Written off' : status === 'recovered' ? 'Recovered' : 'Outstanding'; }

  private base(kind: string) {
    const f = this.form;
    return { kind, date: this.require(f.date, 'Choose the date.'),
      amountPaisa: this.require(toPaisa(f.amount), 'Enter an amount above zero, with up to 2 decimal places.'),
      note: f.note, requestId: f.requestId } as any;
  }
  /** Paid now, or put on an account. The user must say which; nothing is assumed. */
  private payment(body: any, key: 'from' | 'to') {
    this.require(this.form.how, 'Choose cash, a bank account, or put it on an account.');
    if (this.form.how === 'account') body.accountId = this.require(this.form.accountId, 'Choose the account.');
    else body[key] = this.side(this.form.how, key === 'from' ? 'paid from' : 'received into');
  }
  private async post(body: any, keep: any) {
    await this.api.post('/documents', body);
    this.resetForm(keep);
    await this.reload();
  }

  saveEntry() {
    return this.run(async () => {
      const spec = this.list!, f = this.form, body = this.base(spec.kind);
      if (spec.categoryType) body.categoryId = this.require(f.categoryId, 'Choose the category.');
      if (spec.either) this.payment(body, spec.either);
      if (this.view === 'wages') body.accountId = this.require(f.accountId, 'Choose the worker.');
      if (this.view === 'personal' || this.view === 'ushr') body.from = this.side(f.how, 'paid from');
      if (this.view === 'ushr') this.require(f.unitId && String(f.group).startsWith('flock:'), 'Choose the farm and flock.');
      if (this.view !== 'personal' && f.unitId) {
        const [type, id] = String(f.group).split(':');
        body.tags = { unitId: f.unitId, ...(type === 'flock' ? { flockId: Number(id) } : {}), ...(type === 'batch' ? { batchId: Number(id) } : {}) };
      }
      await this.post(body, { date: f.date });
    }, 'Saved.');
  }
  addCategory(type: string) {
    return this.run(async () => {
      this.require(this.categoryName.trim(), 'Enter the category name.');
      await this.api.post('/categories', { type, name: this.categoryName.trim() });
      this.categoryName = '';
      await this.loadLookups();
    }, 'Category added.');
  }
  saveLoan() {
    return this.run(async () => {
      const f = this.form, action = this.require(this.loanActions.find(a => a.key === f.action), 'Choose what happened.');
      const body = this.base(action.kind);
      body.accountId = this.require(f.accountId, 'Choose the loan account.');
      if (action.kind === 'opening_account') body.direction = action.key === 'old_given' ? 'they_owe_us' : 'we_owe_them';
      else if (action.kind === 'payment') body.from = this.side(f.how, 'paid from');
      else body.to = this.side(f.how, 'received into');
      await this.post(body, { action: f.action, date: f.date });
    }, 'Saved.');
  }
  addAsset() {
    return this.run(async () => {
      this.require(this.assetForm.name.trim(), 'Enter the asset name.');
      await this.api.post('/assets', this.assetForm);
      this.assetForm = { name: '', notes: '' };
      await this.reload();
    }, 'Asset added.');
  }
  saveAsset() {
    return this.run(async () => {
      const f = this.form, body = this.base(f.kind);
      body.assetId = this.require(f.assetId, 'Choose the asset.');
      if (f.kind !== 'asset_opening') this.payment(body, f.kind === 'asset_sale' ? 'to' : 'from');
      await this.post(body, { kind: f.kind, date: f.date });
    }, 'Saved.');
  }
  voidAsset(asset: any) {
    const doc = asset.sale ?? asset.cost;
    this.askVoid(`/documents/${doc.docId}/void`, this.docName(doc));
  }

  resetNote() { this.noteForm = { noteId: null, person: '', phone: '', date: this.today, amount: '', status: 'outstanding', notes: '' }; }
  editNote(n: any) {
    this.noteForm = { ...n, amount: n.amountPaisa ? String(n.amountPaisa / 100) : '' };
  }
  saveNote(archive = false) {
    return this.run(async () => {
      const n = this.noteForm;
      this.require(n.person.trim(), 'Enter the name.');
      const body: any = { person: n.person, phone: n.phone, date: n.date, status: n.status, notes: n.notes,
        amountPaisa: String(n.amount).trim() ? this.require(toPaisa(n.amount), 'Check the amount.') : 0 };
      if (n.noteId) await this.api.put('/debt-notes/' + n.noteId, { ...body, version: n.version, archived: archive });
      else await this.api.post('/debt-notes', body);
      this.resetNote();
      await this.reload();
    }, archive ? 'Note put away.' : 'Note saved.');
  }

  printList() {
    const title = this.views.find(v => v.key === this.view)?.label ?? '';
    printDocument({ business: this.businessName, title, facts: [['From', this.from], ['To', this.to]],
      columns: ['Date', 'Entry', 'Category or account', 'Paid with', 'Description', 'Amount'],
      rows: this.entries.map(e => [e.date, this.docName(e), this.who(e), e.paidWith ?? '', e.note, this.rupees(e.amountPaisa)]),
      totals: [['Total', this.rupees(this.totalPaisa)]] });
  }
}

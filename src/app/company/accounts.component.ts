import { Component, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CompanyScreen } from './company-screen';
import { MessagesComponent } from './messages.component';
import { printDocument } from './company-print';

const KINDS = [
  { key: 'customer', label: 'Customers' }, { key: 'broker', label: 'Brokers' }, { key: 'supplier', label: 'Suppliers' },
  { key: 'worker', label: 'Workers' }, { key: 'other', label: 'Other Ledgers' }, { key: 'loan', label: 'Loan accounts' },
];

@Component({
  selector: 'co-accounts',
  standalone: true,
  imports: [FormsModule, MessagesComponent],
  template: `
    <div class="co-sub">
      @for (k of kinds; track k.key) {
        <button type="button" [class.on]="kind === k.key" (click)="choose(k.key)">{{ k.label }}</button>
      }
    </div>
    <co-messages [screen]="this" />

    @if (open; as s) {
      <section class="co-card">
        <div class="co-row"><button type="button" (click)="open = null">Back to the list</button>
          <button type="button" (click)="printStatement()">Print statement</button></div>
        <h2 style="margin-top:12px">{{ s.account.name }}</h2>
        <p class="co-total"><span>{{ whoOwes(s.balancePaisa) }}</span> <span>{{ rupees(abs(s.balancePaisa)) }}</span></p>
        @if (s.linked) {
          <p class="co-note"><span>Linked account:</span> {{ s.linked.name }} — <span>{{ whoOwes(s.linked.balancePaisa) }}</span>
            {{ rupees(abs(s.linked.balancePaisa)) }}</p>
        }
        <div class="co-scroll"><table>
          <tr><th>Date</th><th>Entry</th><th>Note</th><th class="num">They owe us</th><th class="num">We owe them</th>
            <th class="num">Not yet matched</th><th class="num">Balance</th></tr>
          @for (row of statementRows; track row.entryId) {
            <tr><td>{{ row.date }}</td><td><span>{{ kindName(row.kind) }}</span> {{ docName(row) }}</td><td>{{ row.note }}</td>
              <td class="num">{{ row.amountPaisa > 0 ? rupees(row.amountPaisa) : '' }}</td>
              <td class="num">{{ row.amountPaisa < 0 ? rupees(-row.amountPaisa) : '' }}</td>
              <td class="num">{{ row.openPaisa ? rupees(row.openPaisa) : '' }}</td>
              <td class="num">{{ rupees(row.running) }}</td></tr>
          } @empty { <tr><td colspan="7">No entries yet.</td></tr> }
        </table></div>
        <p class="co-note">Payments are matched to the oldest bill first, unless a bill was picked. Anything not matched is an advance.
          A positive balance means they owe us.</p>

        @if (can('accounts.manage')) {
          <h3>Edit account</h3>
          <div class="co-grid">
            <label>Name<input [(ngModel)]="edit.name" name="editName" maxlength="120"></label>
            <label>Phone<input [(ngModel)]="edit.phone" name="editPhone" maxlength="40"></label>
            <label>Notes<input [(ngModel)]="edit.notes" name="editNotes" maxlength="500"></label>
            <label class="co-check"><input type="checkbox" [(ngModel)]="edit.active" name="editActive">Active</label>
            <button type="button" [disabled]="busy" (click)="saveEdit()">Save changes</button>
          </div>
          @if (s.account.kind === 'broker' || s.account.kind === 'customer') {
            <h3>Same person as a broker and a customer</h3>
            <div class="co-row">
              @if (s.linked) { <button type="button" [disabled]="busy" (click)="link(null)">Remove link</button> }
              @else {
                <select [(ngModel)]="linkId" name="linkId" aria-label="Account to link">
                  <option [ngValue]="null">Select account</option>
                  @for (a of accountsOf(s.account.kind === 'broker' ? 'customer' : 'broker'); track a.accountId) {
                    <option [ngValue]="a.accountId">{{ a.name }}</option>
                  }
                </select>
                <button type="button" [disabled]="busy || !linkId" (click)="link(linkId)">Link accounts</button>
              }
            </div>
          }
        }
      </section>
    } @else {
      @if (can('accounts.manage')) {
        <section class="co-card">
          <h2>New account</h2>
          <div class="co-grid">
            <label>Name<input [(ngModel)]="form.name" name="name" maxlength="120"></label>
            <label>Phone<input [(ngModel)]="form.phone" name="phone" maxlength="40"></label>
            <label>Notes<input [(ngModel)]="form.notes" name="notes" maxlength="500"></label>
            <button type="button" class="co-primary" [disabled]="busy" (click)="add()">Add account</button>
          </div>
        </section>
      }
      <section class="co-card">
        <div class="co-grid"><label>Search<input [(ngModel)]="search" name="search" (keyup.enter)="refresh()"></label>
          <button type="button" (click)="refresh()">Search</button></div>
        <div class="co-scroll"><table>
          <tr><th>Name</th><th>Phone</th><th>Who owes</th><th class="num">Balance</th><th></th></tr>
          @for (a of accounts; track a.accountId) {
            <tr><td>{{ a.name }}{{ a.active ? '' : ' (closed)' }}</td><td>{{ a.phone }}</td><td>{{ whoOwes(a.balancePaisa) }}</td>
              <td class="num">{{ rupees(abs(a.balancePaisa)) }}</td>
              <td><button type="button" (click)="show(a.accountId)">Statement</button></td></tr>
          } @empty { <tr><td colspan="5">No accounts yet.</td></tr> }
        </table></div>
        @if (offset > 0 || more) {
          <div class="co-row"><button type="button" [disabled]="!offset" (click)="page(-50)">Previous</button>
            <button type="button" [disabled]="!more" (click)="page(50)">Next</button></div>
        }
      </section>
    }
  `,
})
export class AccountsComponent extends CompanyScreen implements OnInit {
  kinds = KINDS;
  kind = 'customer';
  search = '';
  offset = 0;
  more = false;
  accounts: any[] = [];
  open: any = null;
  statementRows: any[] = [];
  form = { name: '', phone: '', notes: '' };
  edit: any = {};
  linkId: number | null = null;

  ngOnInit() { return this.run(async () => { await this.loadLookups(); await this.load(); }); }
  abs(value: number) { return Math.abs(value); }
  whoOwes(value: number) { return value > 0 ? 'They owe us' : value < 0 ? 'We owe them' : 'Nothing owed'; }

  private async load() {
    const r = await this.api.get(`/accounts?kind=${this.kind}&offset=${this.offset}&search=${encodeURIComponent(this.search)}`);
    this.accounts = r.accounts; this.more = r.more;
  }
  refresh() { this.offset = 0; return this.run(() => this.load()); }
  page(step: number) { this.offset = Math.max(0, this.offset + step); return this.run(() => this.load()); }
  choose(kind: string) { this.kind = kind; this.open = null; this.search = ''; return this.refresh(); }

  add() {
    return this.run(async () => {
      this.require(this.form.name.trim(), 'Enter the name.');
      await this.api.post('/accounts', { kind: this.kind, ...this.form });
      this.form = { name: '', phone: '', notes: '' };
      await this.loadLookups(); await this.load();
    }, 'Account added.');
  }

  private async loadStatement(accountId: number) {
    this.open = await this.api.get('/accounts/' + accountId);
    let running = 0;
    this.statementRows = this.open.entries.map((e: any) => ({ ...e, running: running += e.amountPaisa }));
    const a = this.open.account;
    this.edit = { name: a.name, phone: a.phone, notes: a.notes, active: a.active, version: a.version };
    this.linkId = null;
  }
  show(accountId: number) { return this.run(() => this.loadStatement(accountId)); }

  saveEdit() {
    const id = this.open.account.accountId;
    return this.run(async () => {
      await this.api.put('/accounts/' + id, this.edit);
      await this.loadLookups(); await this.loadStatement(id); await this.load();
    }, 'Account saved.');
  }
  link(otherId: number | null) {
    const id = this.open.account.accountId;
    return this.run(async () => {
      await this.api.put(`/accounts/${id}/link`, { otherId });
      await this.loadStatement(id);
    }, 'Saved.');
  }

  printStatement() {
    const s = this.open;
    printDocument({
      business: this.businessName, title: 'Account statement',
      facts: [['Name', s.account.name], ['Phone', s.account.phone], ['Printed on', this.today]],
      columns: ['Date', 'Entry', 'Note', 'They owe us', 'We owe them', 'Balance'],
      rows: this.statementRows.map(r => [r.date, `${this.kindName(r.kind)} ${this.docName(r)}`, r.note,
        r.amountPaisa > 0 ? this.rupees(r.amountPaisa) : '', r.amountPaisa < 0 ? this.rupees(-r.amountPaisa) : '', this.rupees(r.running)]),
      totals: [[this.whoOwes(s.balancePaisa), this.rupees(Math.abs(s.balancePaisa))]],
    });
  }
}

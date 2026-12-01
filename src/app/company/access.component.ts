import { Component, OnInit, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { AdminApi } from '../admin/admin-api.service';
import { CompanyScreen } from './company-screen';
import { MessagesComponent } from './messages.component';

const LABELS: Record<string, string> = {
  'accounts.view': 'See account balances and statements', 'accounts.manage': 'Add and edit accounts',
  'banks.manage': 'Add and edit bank accounts', 'money.view': 'See cash, bank and money entries',
  'money.receive': 'Receive money', 'money.pay': 'Pay money', 'money.transfer': 'Transfer between accounts',
  'money.opening': 'Enter opening figures', 'money.void': 'Void money entries', 'history.view': 'See change history (shows amounts)',
  'stock.view': 'See stock quantities', 'costs.view': 'See stock costs and flock costs', 'stock.manage': 'Edit products and selling prices',
  'stock.opening': 'Enter opening stock', 'stock.purchase': 'Record purchases and purchase returns',
  'stock.issue': 'Issue to farm and return from farm', 'stock.void': 'Void stock entries', 'eggs.collect': 'Record egg collection',
  'expenses.manage': 'Record expenses and expense categories', 'income.manage': 'Record other income',
  'wages.record': 'Record wages', 'assets.manage': 'Record assets', 'personal.manage': 'Record personal expenses and ushr payments',
  'notes.manage': 'Use the Debt Payment notebook',
  'sales.view': 'See sales', 'sales.create': 'Record sales and returns', 'sales.void': 'Void sales',
};

@Component({
  selector: 'co-access',
  standalone: true,
  imports: [FormsModule, MessagesComponent],
  template: `
    <co-messages [screen]="this" />
    <section class="co-card">
      <h2>What each staff member can do</h2>
      <p class="co-note">Staff start with no access. The owner can do everything. A farm login should have only stock quantities,
        farm issue and egg collection. Staff accounts are created on the old Staff screen.</p>
      <div class="co-grid">
        <label>Staff member<select [(ngModel)]="userId" name="staff" (ngModelChange)="load($event)">
          <option [ngValue]="null">Select</option>
          @for (u of staff; track u.userId) { <option [ngValue]="u.userId">{{ u.username }}</option> }
        </select></label>
      </div>
      @if (userId) {
        <div class="co-grid" style="margin-top:12px">
          @for (p of available; track p) {
            <label class="co-check"><input type="checkbox" [(ngModel)]="held[p]" [name]="p">{{ label(p) }}</label>
          }
        </div>
        <div class="co-row"><button type="button" class="co-primary" [disabled]="busy" (click)="save()">Save access</button></div>
      }
    </section>
  `,
})
export class AccessComponent extends CompanyScreen implements OnInit {
  private admin = inject(AdminApi);
  staff: { userId: number; username: string }[] = [];
  userId: number | null = null;
  available: string[] = [];
  held: Record<string, boolean> = {};

  ngOnInit() {
    return this.run(async () => {
      const r = await this.admin.request('GET', '/api/account/staff');
      if (!r.success) throw new Error(r.error);
      this.staff = r.users.filter((u: any) => u.role === 'staff')
        .map((u: any) => ({ userId: u.userId ?? u.user_id, username: u.username }));
    });
  }
  label(permission: string) { return LABELS[permission] ?? permission; }
  load(userId: number | null) {
    this.available = [];
    if (!userId) return;
    return this.run(async () => {
      const r = await this.api.get(`/staff/${userId}/permissions`);
      this.available = r.available;
      this.held = Object.fromEntries(r.available.map((p: string) => [p, r.permissions.includes(p)]));
    });
  }
  save() {
    return this.run(async () => {
      await this.api.put(`/staff/${this.userId}/permissions`, { permissions: this.available.filter(p => this.held[p]) });
    }, 'Access saved. It applies at once.');
  }
}

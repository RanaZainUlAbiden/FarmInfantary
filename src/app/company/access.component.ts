import { Component, OnInit, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { AdminApi } from '../admin/admin-api.service';
import { CompanyScreen } from './company-screen';
import { MessagesComponent } from './messages.component';
import { decryptBackup, encryptBackup, MIN_PASSWORD_LENGTH } from '../shared/utils/backup-crypto';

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
  'farm.view': 'See farm work and farm reports', 'farm.record': 'Record daily health, medicine and vaccines',
  'farm.manage': 'Add and edit farms, flocks and batches',
  'reports.view': 'See profit reports (sales, costs, wages and expenses)',
  'sales.view': 'See sales', 'sales.create': 'Record sales and returns', 'sales.void': 'Void sales',
};

@Component({
  selector: 'co-access',
  standalone: true,
  imports: [FormsModule, MessagesComponent],
  template: `
    <co-messages [screen]="this" />
    <section class="co-card">
      <h2>Staff accounts</h2>
      @if (team) {
        <p class="co-note"><span>Staff accounts in use:</span> {{ team.active_staff }} / {{ team.staff_seat_limit }}</p>
        @if (team.active_staff < team.staff_seat_limit) {
          <div class="co-grid">
            <label>Staff username<input [(ngModel)]="newName" name="newName" maxlength="64" autocomplete="off"></label>
            <label>Staff password<input type="password" [(ngModel)]="newPassword" name="newPassword" maxlength="128" autocomplete="new-password"></label>
            <button type="button" [disabled]="busy" (click)="createStaff()">Create staff account</button>
          </div>
        } @else { <p class="co-note">No free staff accounts. Ask your platform administrator to add more.</p> }
      }
    </section>
    <section class="co-card">
      <h2>What each staff member can do</h2>
      <p class="co-note">Staff start with no access. The owner can do everything. A farm login should have only farm work and egg collection.</p>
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
    <section class="co-card">
      <h2>Your data</h2>
      <p class="co-note">Download a copy of this business's records. It is not a replacement for server backups.</p>
      <div class="co-row"><a href="/api/account/export" download>Export business data</a></div>
    </section>
    <section class="co-card">
      <h2>Backup to this device</h2>
      <p class="co-note">Save a locked copy of all your business records on this device. Only your password opens it. We cannot open it for you, so keep the password safe.</p>
      <div class="co-grid">
        <label>Backup password<input type="password" [(ngModel)]="backupPassword" name="backupPassword" maxlength="128" autocomplete="new-password"></label>
        <label>Type the password again<input type="password" [(ngModel)]="backupPasswordAgain" name="backupPasswordAgain" maxlength="128" autocomplete="new-password"></label>
      </div>
      <div class="co-row"><button type="button" class="co-primary" [disabled]="busy" (click)="downloadBackup()">Save backup</button></div>
      <h3>Restore a backup</h3>
      <p class="co-note">A backup can be restored only into a business with no records. Restoring never replaces or mixes with existing records.</p>
      <div class="co-grid">
        <label>Backup file<input type="file" accept=".json,.fibackup" (change)="pickFile($event)"></label>
        <label>Backup password<input type="password" [(ngModel)]="restorePassword" name="restorePassword" maxlength="128" autocomplete="off"></label>
      </div>
      <div class="co-row"><button type="button" [disabled]="busy || !restoreText" (click)="openBackup()">Check the backup</button></div>
      @if (restoreFile) {
        <p class="co-ok">This backup was made {{ restoreFile.exportedAt }} and holds {{ restoreRows }} records.</p>
        <div class="co-grid">
          <label>Type RESTORE to confirm<input [(ngModel)]="restoreConfirm" name="restoreConfirm" autocomplete="off"></label>
        </div>
        <div class="co-row"><button type="button" class="co-primary" [disabled]="busy || restoreConfirm !== 'RESTORE'" (click)="restoreNow()">Restore now</button></div>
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
  team: any = null;
  newName = '';
  newPassword = '';
  backupPassword = '';
  backupPasswordAgain = '';
  restorePassword = '';
  restoreConfirm = '';
  restoreText = '';
  restoreFile: any = null;
  restoreRows = 0;

  ngOnInit() { return this.run(() => this.loadStaff()); }
  private async loadStaff() {
    const r = await this.admin.request('GET', '/api/account/staff');
    if (!r.success) throw new Error(r.error);
    this.team = r.farm;
    this.staff = r.users.filter((u: any) => u.role === 'staff')
      .map((u: any) => ({ userId: u.userId ?? u.user_id, username: u.username }));
  }
  createStaff() {
    return this.run(async () => {
      this.require(/^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/.test(this.newName.trim()),
        'Enter a username of 3 to 64 letters, numbers, dots, underscores or hyphens.');
      this.require(this.newPassword, 'Enter a password.');
      try {
        const r = await this.admin.request('POST', '/api/account/staff', { username: this.newName.trim(), password: this.newPassword });
        if (!r.success) throw new Error(r.error);
        this.newName = '';
      } finally { this.newPassword = ''; }
      await this.loadStaff();
    }, 'Staff account created. Now choose what it can do.');
  }
  /** Gets this business's records, locks them with the password in this browser, and saves the file. */
  downloadBackup() {
    return this.run(async () => {
      this.require(this.backupPassword === this.backupPasswordAgain, 'The two passwords are not the same.');
      this.require([...this.backupPassword].length >= MIN_PASSWORD_LENGTH, `Use a password of at least ${MIN_PASSWORD_LENGTH} characters.`);
      try {
        const r = await this.admin.request('GET', '/api/account/backup');
        if (!r.success) throw new Error(r.error);
        const { success, ...file } = r;
        const plain = JSON.stringify(file);
        const locked = await encryptBackup(plain, this.backupPassword);
        // Prove the file opens with this password before it is saved.
        if (await decryptBackup(locked, this.backupPassword) !== plain) throw new Error('The backup could not be checked. Try again.');
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([locked], { type: 'application/json' }));
        link.download = `farminfantary-backup-${new Date().toISOString().slice(0, 10)}.fibackup.json`;
        document.body.appendChild(link); link.click(); link.remove();
        setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
      } finally { this.backupPassword = this.backupPasswordAgain = ''; }
    }, 'Backup saved and checked. Keep the file and the password somewhere safe.');
  }
  pickFile(event: Event) {
    const input = event.target as HTMLInputElement, file = input.files?.[0];
    this.restoreFile = null; this.restoreText = ''; this.restoreConfirm = '';
    if (!file) return;
    if (file.size > 60 * 1024 * 1024) { this.error = 'That file is too large.'; this.render(); return; }
    return file.text().then(text => { this.restoreText = text; this.render(); });
  }
  openBackup() {
    return this.run(async () => {
      this.require(this.restorePassword, 'Enter the backup password.');
      try {
        const file = JSON.parse(await decryptBackup(this.restoreText, this.restorePassword));
        this.restoreRows = Object.values(file.counts ?? {}).reduce((sum: number, n: any) => sum + Number(n || 0), 0);
        this.restoreFile = file;
      } finally { this.restorePassword = ''; }
    }, 'The backup opened. Check the details, then confirm.');
  }
  restoreNow() {
    return this.run(async () => {
      const r = await this.admin.request('POST', '/api/account/restore', { backup: this.restoreFile, confirm: this.restoreConfirm });
      if (!r.success) throw new Error(r.error);
      this.restoreFile = null; this.restoreText = ''; this.restoreConfirm = '';
    }, 'Restored. Sign in again or reload to see your records.');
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

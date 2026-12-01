/**
 * What every 2.0 screen does the same way: load, save once, show the server's
 * message, and ask for a reason before voiding.
 */
import { ChangeDetectorRef, Directive, inject } from '@angular/core';
import { AuthService } from '../shared/services/auth.service';
import { CompanyApi, rupees, milli, docName, KIND_NAMES, newRequestId } from './company-api';

@Directive()
export abstract class CompanyScreen {
  protected api = inject(CompanyApi);
  protected auth = inject(AuthService);
  private changes = inject(ChangeDetectorRef);

  readonly rupees = rupees;
  readonly milli = milli;
  readonly docName = docName;
  readonly kindName = (kind: string) => KIND_NAMES[kind] ?? kind;

  busy = false;
  error = '';
  message = '';
  lookups: any = { accounts: [], bankAccounts: [], farms: [], flocks: [], batches: [], products: [], categories: [] };
  /** Set while asking why an entry is being voided. */
  voiding: { path: string; label: string; reason: string } | null = null;

  get today() { return this.api.today; }
  can(...names: string[]) { return this.api.can(...names); }
  get businessName(): string { return this.auth.getCurrentFarm()?.farm_name ?? ''; }

  protected render() { this.changes.detectChanges(); }

  accountsOf(...kinds: string[]) { return this.lookups.accounts.filter((a: any) => kinds.includes(a.kind)); }
  accountName(id: number) { return this.lookups.accounts.find((a: any) => a.accountId === id)?.name ?? ''; }
  flocksOf(unitId: number | null) { return this.lookups.flocks.filter((f: any) => f.unitId === unitId); }
  batchesOf(unitId: number | null) { return this.lookups.batches.filter((b: any) => b.unitId === unitId); }
  productOf(id: number | null) { return this.lookups.products.find((p: any) => p.productId === id); }
  unitsOf(id: number | null): any[] { return this.productOf(id)?.units ?? []; }
  tagText(row: any): string {
    const farm = this.lookups.farms.find((f: any) => f.unitId === row.unitId)?.name;
    const group = this.lookups.flocks.find((f: any) => f.flockId === row.flockId)?.name
      ?? this.lookups.batches.find((b: any) => b.batchId === row.batchId)?.name;
    return [farm, group].filter(Boolean).join(' / ');
  }

  async loadLookups() { this.lookups = await this.api.get('/lookups'); }

  /** Runs one action at a time and always shows what happened. */
  protected async run(work: () => Promise<void>, success = '') {
    if (this.busy) return;
    this.busy = true; this.error = ''; this.message = ''; this.render();
    try { await work(); this.message = success; }
    catch (e: any) { this.error = e?.message || 'Something went wrong.'; }
    finally { this.busy = false; this.render(); }
  }

  /** Throws the first problem found, so a form can list its checks in order. */
  protected require<T>(value: T | null | undefined | false | '', problem: string): T {
    if (value === null || value === undefined || value === false || value === '') throw new Error(problem);
    return value as T;
  }
  protected newId() { return newRequestId(); }

  askVoid(path: string, label: string) {
    this.voiding = { path, label, reason: '' }; this.error = this.message = '';
    this.render();
    // The box is at the top of the screen; the button that opened it may be far below.
    setTimeout(() => document.querySelector('.co-void')?.scrollIntoView({ block: 'start' }));
  }

  async confirmVoid(after: () => Promise<void>) {
    const pending = this.voiding;
    if (!pending) return;
    await this.run(async () => {
      this.require(pending.reason.trim(), 'Enter the reason.');
      await this.api.post(pending.path, { reason: pending.reason.trim() });
      this.voiding = null;
      await after();
    }, 'The entry is void. It stays in the history.');
  }

  /** "cash" or "bank:7" from a pick list, as the server expects it. Never defaults. */
  protected side(value: string, label: string) {
    this.require(value, `Choose cash or a bank account (${label}).`);
    return value === 'cash' ? { place: 'cash' } : { place: 'bank', bankAccountId: Number(value.slice(5)) };
  }
}

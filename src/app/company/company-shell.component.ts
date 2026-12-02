import { ChangeDetectorRef, Component, ElementRef, OnDestroy, OnInit, ViewEncapsulation, inject } from '@angular/core';
import { watchTables } from './phone-tables';
import { RouterLink, RouterLinkActive, RouterOutlet, Router } from '@angular/router';
import { AuthService } from '../shared/services/auth.service';
import { LanguageService } from '../shared/services/language.service';
import { CompanyApi } from './company-api';

@Component({
  selector: 'app-company-shell',
  standalone: true,
  imports: [RouterOutlet, RouterLink, RouterLinkActive],
  encapsulation: ViewEncapsulation.None,
  styleUrl: './company.scss',
  template: `
    <div class="co">
      <header class="co-top">
        <div>
          <strong>{{ auth.getCurrentFarm()?.farm_name }}</strong>
          <small>Version 2.0</small>
        </div>
        <div class="co-actions">
          <button type="button" class="co-quiet" (click)="language.toggle()" title="Language / زبان">
            {{ language.lang() === 'ur' ? 'EN' : 'اردو' }}
          </button>
          <button type="button" class="co-quiet" (click)="signOut()">Sign out</button>
        </div>
      </header>
      <nav class="co-tabs" aria-label="Sections">
        @for (tab of tabs; track tab.path) {
          <a [routerLink]="tab.path" routerLinkActive="on">{{ tab.label }}</a>
        }
      </nav>
      @if (api.notice || api.paused) {
        <p class="co-notice" role="status">{{ api.notice }} @if (api.paused) { <strong>Entries are paused for now. You can still look at your records.</strong> }</p>
      }
      <main class="co-main">
        @if (loading) { <p>Loading...</p> }
        @else if (problem) {
          <p class="co-error" role="alert">{{ problem }}</p>
          <button type="button" (click)="load()">Try again</button>
        }
        @else if (!tabs.length) { <p>You have no access yet. Ask the owner to give you permissions.</p> }
        @else { <router-outlet /> }
      </main>
    </div>
  `,
})
export class CompanyShellComponent implements OnInit, OnDestroy {
  private host = inject<ElementRef<HTMLElement>>(ElementRef);
  private stopTables: (() => void) | null = null;
  auth = inject(AuthService);
  language = inject(LanguageService);
  api = inject(CompanyApi);
  private router = inject(Router);
  private changes = inject(ChangeDetectorRef);
  loading = true;
  problem = '';
  tabs: { path: string; label: string }[] = [];

  ngOnInit() {
    this.stopTables = watchTables(this.host.nativeElement);
    return this.load();
  }
  ngOnDestroy() { this.stopTables?.(); }

  async load() {
    this.loading = true; this.problem = '';
    try {
      await this.api.loadMe();
      const can = (...n: string[]) => this.api.can(...n);
      this.tabs = [
        // First for the office; a farm login has none of these and starts on Farm work.
        { path: 'overview', label: 'Overview', show: can('money.view', 'accounts.view', 'reports.view') },
        { path: 'farm', label: 'Farm work', show: can('farm.view', 'farm.record', 'farm.manage', 'eggs.collect') },
        { path: 'accounts', label: 'Accounts', show: can('accounts.view') },
        { path: 'money', label: 'Money', show: can('money.view', 'money.receive', 'money.pay', 'money.transfer', 'money.opening') },
        { path: 'stock', label: 'Stock', show: can('stock.view', 'stock.manage', 'stock.purchase', 'stock.issue', 'stock.opening') },
        { path: 'sales', label: 'Sales', show: can('sales.view', 'sales.create') },
        { path: 'other-money', label: 'Expenses and more', show: can('expenses.manage', 'income.manage', 'wages.record',
          'assets.manage', 'personal.manage', 'notes.manage') || (can('accounts.view') && can('money.pay', 'money.receive')) },
        { path: 'reports', label: 'Reports', show: can('reports.view', 'stock.view', 'accounts.view', 'money.view') },
        { path: 'opening', label: 'Opening figures', show: can('money.opening') ||
          ['reports.view', 'accounts.view', 'money.view', 'costs.view'].every(p => can(p)) },
        { path: 'staff-access', label: 'Staff access', show: this.auth.getCurrentUser()?.role === 'farm_admin' },
      ].filter(t => t.show);
      const here = this.router.url.split('/')[2]?.split('?')[0];
      if (this.tabs.length && !this.tabs.some(t => t.path === here)) {
        await this.router.navigate(['/company', this.tabs[0].path], { replaceUrl: true });
      }
    } catch (e: any) { this.problem = e.message; }
    this.loading = false;
    this.changes.detectChanges();
  }

  async signOut() { await this.auth.logout(); }
}

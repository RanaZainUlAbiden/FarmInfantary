import { Routes } from '@angular/router';
import { signedInGuard, adminGuard } from './shared/guards/session.guard';

/**
 * Every screen asks the server through typed actions. Nothing here, or anywhere
 * in the browser, builds or sends SQL.
 */
export const routes: Routes = [
  { path: '', redirectTo: 'login', pathMatch: 'full' },
  { path: 'login', loadComponent: () => import('./auth/login/login.component').then(m => m.LoginComponent) },
  {
    path: 'company',
    canActivate: [signedInGuard],
    loadComponent: () => import('./company/company-shell.component').then(m => m.CompanyShellComponent),
    children: [
      { path: 'overview', loadComponent: () => import('./company/overview.component').then(m => m.OverviewComponent) },
      { path: 'opening', loadComponent: () => import('./company/opening.component').then(m => m.OpeningComponent) },
      { path: 'reports', loadComponent: () => import('./company/reports.component').then(m => m.ReportsComponent) },
      { path: 'farm', loadComponent: () => import('./company/farm.component').then(m => m.FarmComponent) },
      { path: 'accounts', loadComponent: () => import('./company/accounts.component').then(m => m.AccountsComponent) },
      { path: 'money', loadComponent: () => import('./company/money.component').then(m => m.MoneyComponent) },
      { path: 'stock', loadComponent: () => import('./company/stock.component').then(m => m.StockComponent) },
      { path: 'sales', loadComponent: () => import('./company/sales.component').then(m => m.SalesComponent) },
      { path: 'other-money', loadComponent: () => import('./company/other-money.component').then(m => m.OtherMoneyComponent) },
      { path: 'staff-access', loadComponent: () => import('./company/access.component').then(m => m.AccessComponent) },
    ],
  },
  { path: 'admin', canActivate: [adminGuard], loadComponent: () => import('./admin/admin.component').then(m => m.AdminComponent) },
  { path: 'access', canActivate: [signedInGuard], loadComponent: () => import('./auth/access/access.component').then(m => m.AccessComponent) },
  // Addresses of the removed old screens.
  { path: 'app', children: [{ path: '**', redirectTo: '/company' }] },
  { path: 'app', redirectTo: 'company', pathMatch: 'full' },
  { path: 'team', redirectTo: 'company/staff-access', pathMatch: 'full' },
  { path: '**', redirectTo: 'login' },
];

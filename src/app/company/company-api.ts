/**
 * The 2.0 screens' only way to the server: typed actions under /api/company.
 * No SQL is ever built or sent from here.
 */
import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom, timeout } from 'rxjs';

@Injectable({ providedIn: 'root' })
export class CompanyApi {
  private http = inject(HttpClient);
  permissions = new Set<string>();
  today = '';
  /** A message from the platform administrator, and whether entries are paused for an upgrade. */
  notice = '';
  paused = false;

  async request<T = any>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<T> {
    try {
      return await firstValueFrom(this.http.request<T>(method, 'api/company' + path, { body }).pipe(timeout(30_000)));
    } catch (error) {
      const message = error instanceof HttpErrorResponse ? error.error?.error : null;
      throw new Error(message || 'Could not reach the server. Check your connection, then check whether it was saved.');
    }
  }
  get<T = any>(path: string) { return this.request<T>('GET', path); }
  post<T = any>(path: string, body: unknown) { return this.request<T>('POST', path, body); }
  put<T = any>(path: string, body: unknown) { return this.request<T>('PUT', path, body); }

  async loadMe() {
    const me = await this.get('/me');
    this.permissions = new Set(me.permissions);
    this.today = me.today;
    this.notice = typeof me.notice === 'string' ? me.notice : '';
    this.paused = me.paused === true;
  }
  /** Only decides what to show. The server checks every action again. */
  can(...names: string[]) { return names.some(n => this.permissions.has(n)); }
}

/** One id per form. It stays the same until a save succeeds, so a retry cannot save twice. */
export const newRequestId = () => crypto.randomUUID();

// ── Money and quantities as text, with no floating point ─────────────────

/** "1234.5" rupees -> 123450 paisa. Null when it is not a plain amount. */
export function toPaisa(text: unknown): number | null {
  const m = /^(\d{1,10})(?:\.(\d{1,2}))?$/.exec(String(text ?? '').trim().replace(/,/g, ''));
  if (!m) return null;
  const value = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
  return value > 0 ? value : null;
}

/** A rate typed in rupees (up to 4 decimals) as a decimal string of paisa. */
export function toPaisaRate(text: unknown): string | null {
  const m = /^(\d{1,10})(?:\.(\d{1,4}))?$/.exec(String(text ?? '').trim().replace(/,/g, ''));
  if (!m) return null;
  const fraction = (m[2] ?? '').padEnd(2, '0');
  const whole = (m[1] + fraction.slice(0, 2)).replace(/^0+(?=\d)/, '');
  const rest = fraction.slice(2).replace(/0+$/, '');
  return rest ? `${whole}.${rest}` : whole;
}

export function rupees(paisa: number | null | undefined): string {
  if (paisa === null || paisa === undefined) return '—';
  const digits = String(Math.abs(paisa)).padStart(3, '0');
  const whole = digits.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const cents = digits.slice(-2);
  return (paisa < 0 ? '-' : '') + 'Rs. ' + whole + (cents === '00' ? '' : '.' + cents);
}

/** Thousandths as text: 10000 -> "10". */
export function milli(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  const digits = String(Math.abs(value)).padStart(4, '0');
  return (value < 0 ? '-' : '') + (digits.slice(0, -3) + '.' + digits.slice(-3)).replace(/\.?0+$/, '');
}

/** A preview only, rounded the way the server rounds. The server works out the saved total. */
export function linePreview(quantity: unknown, rateRupees: unknown): number | null {
  const q = /^(\d{1,10})(?:\.(\d{1,3}))?$/.exec(String(quantity ?? '').trim());
  const rate = toPaisaRate(rateRupees);
  if (!q || rate === null) return null;
  const [whole, fraction = ''] = rate.split('.');
  const numerator = BigInt(q[1] + (q[2] ?? '')) * BigInt(whole + fraction);
  const denominator = 10n ** BigInt((q[2] ?? '').length + fraction.length);
  return Number((numerator * 2n + denominator) / (denominator * 2n));
}

export const KIND_NAMES: Record<string, string> = {
  opening_cash: 'Opening cash', opening_bank: 'Opening bank balance', owner_cash_in: 'Owner added money',
  opening_account: 'Opening account balance', receipt: 'Receive voucher', payment: 'Payment voucher',
  transfer: 'Bank transfer', broker_to_supplier: 'Broker paid supplier', sale: 'Product sale', purchase: 'Purchase',
  opening_stock: 'Opening stock', purchase_return: 'Purchase return', farm_issue: 'Issue to farm',
  farm_return: 'Return from farm', egg_collection: 'Egg collection', opening_eggs: 'Opening eggs',
  sales_return: 'Sales return', bird_sale: 'Bird sale', egg_sale: 'Egg sale', hen_sale: 'Hen sale', egg_return: 'Egg return',
  expense: 'Expense', other_income: 'Other income', wage: 'Wage', personal_expense: 'Personal expense',
  ushr_payment: 'Ushr payment', asset_purchase: 'Asset purchase', asset_opening: 'Asset owned before', asset_sale: 'Asset sale',
};
const PREFIX: Record<string, string> = {
  receipt: 'RV', payment: 'PV', transfer: 'TR', broker_to_supplier: 'BS', sale: 'SB', sales_return: 'SR', bird_sale: 'BD',
  egg_sale: 'ES', hen_sale: 'HS', egg_return: 'ER', purchase: 'PB', purchase_return: 'PR', farm_issue: 'IF', farm_return: 'RF',
  egg_collection: 'EC', expense: 'EX', other_income: 'OI', wage: 'WG', personal_expense: 'PE', ushr_payment: 'US',
  asset_purchase: 'AP', asset_opening: 'AO', asset_sale: 'AS',
};
export const docName = (d: { kind: string; number?: number | null; docId: number }) =>
  `${PREFIX[d.kind] ?? 'E'}-${String(d.number ?? d.docId).padStart(4, '0')}`;

export const EGG_GRADES = [
  { key: 'broken', label: 'Broken' }, { key: 'goli', label: 'Goli' }, { key: 'dirty', label: 'Dirty' },
  { key: 'normal', label: 'Normal' }, { key: 'jumbo', label: 'Jumbo' },
];

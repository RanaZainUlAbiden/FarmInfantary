/** The dashboard. It only shows figures; the server sends only what this person may see. */
import { Component, OnInit } from '@angular/core';
import { CompanyScreen } from './company-screen';
import { MessagesComponent } from './messages.component';

@Component({
  selector: 'co-overview',
  standalone: true,
  imports: [MessagesComponent],
  template: `
    <co-messages [screen]="this" />
    <div class="co-row" style="margin:0 0 12px"><button type="button" [disabled]="busy" (click)="load()">Refresh</button></div>
    @if (data) {
      @if (data.money) {
        <section class="co-card"><h2>Cash and bank</h2>
          <div class="co-figures">
            @for (p of data.money.places; track p.bankAccountId) {
              <div class="co-figure"><span>{{ p.name }}</span><strong>{{ rupees(p.paisa) }}</strong></div>
            }
            <div class="co-figure"><span>Cash and bank together</span><strong>{{ rupees(data.money.totalPaisa) }}</strong></div>
          </div>
        </section>
      }
      @if (data.owed) {
        <section class="co-card"><h2>Amounts owed</h2>
          <div class="co-figures">
            <div class="co-figure"><span>Others owe us</span><strong>{{ rupees(data.owed.theyOweUsPaisa) }}</strong></div>
            <div class="co-figure"><span>We owe others</span><strong>{{ rupees(data.owed.weOweThemPaisa) }}</strong></div>
          </div>
        </section>
      }
      @if (data.month) {
        <section class="co-card"><h2>This month</h2>
          <div class="co-figures">
            <div class="co-figure"><span>Income</span><strong>{{ rupees(data.month.incomePaisa) }}</strong></div>
            <div class="co-figure"><span>Costs</span><strong>{{ rupees(data.month.costPaisa) }}</strong></div>
            <div class="co-figure"><span>{{ data.month.profitPaisa < 0 ? 'Loss' : 'Profit' }}</span><strong>{{ rupees(data.month.profitPaisa) }}</strong></div>
          </div>
          <p class="co-note">Profit counts all sales, paid or not. Stock counts as a cost when it is sold or issued to a farm.</p>
        </section>
      }
      @if (data.stock) {
        <section class="co-card"><h2>Stock</h2>
          <div class="co-figures">
            <div class="co-figure"><span>Products in stock</span><strong>{{ data.stock.products }}</strong></div>
            @if (data.stock.costPaisa !== undefined) { <div class="co-figure"><span>Stock cost</span><strong>{{ rupees(data.stock.costPaisa) }}</strong></div> }
            <div class="co-figure"><span>Eggs in stock</span><strong>{{ data.stock.eggs }}</strong></div>
          </div>
        </section>
      }
      @if (data.flocks) {
        <section class="co-card"><h2>Open flocks</h2><div class="co-scroll"><table>
          <tr><th>Flock</th><th>Farm</th><th class="num">Birds left</th><th class="num">Deaths</th><th class="num">FCR (higher is better)</th></tr>
          @for (g of data.flocks; track g.id) {
            <tr><td>{{ g.name }}</td><td>{{ g.farm }}</td><td class="num">{{ g.left ?? '—' }}</td><td class="num">{{ g.deaths }}</td><td class="num">{{ g.fcr ?? '—' }}</td></tr>
          } @empty { <tr><td colspan="5">No open flocks.</td></tr> }
        </table></div></section>
      }
      @if (data.batches) {
        <section class="co-card"><h2>Open batches</h2><div class="co-scroll"><table>
          <tr><th>Batch</th><th>Farm</th><th class="num">Hens left</th><th class="num">Eggs collected today</th></tr>
          @for (g of data.batches; track g.id) {
            <tr><td>{{ g.name }}</td><td>{{ g.farm }}</td><td class="num">{{ g.hensLeft }}</td><td class="num">{{ g.eggsToday }}</td></tr>
          } @empty { <tr><td colspan="4">No open batches.</td></tr> }
        </table></div></section>
      }
    }
  `,
})
export class OverviewComponent extends CompanyScreen implements OnInit {
  data: any = null;
  ngOnInit() { return this.load(); }
  load() { return this.run(async () => { this.data = (await this.api.get('/overview')).overview; }); }
}

/**
 * The farm screens: they record work only. Nothing here has a money field, and
 * the server refuses a farm login any money action whatever a screen sends.
 */
import { Component, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CompanyScreen } from './company-screen';
import { MessagesComponent } from './messages.component';
import { EGG_GRADES } from './company-api';
import { printDocument } from './company-print';

type Module = 'broiler' | 'layer';
const VIEWS: { key: string; label: string; needs: string[]; only?: Module }[] = [
  { key: 'health', label: 'Flock Health', needs: ['farm.view'] },
  { key: 'eggs', label: 'Egg Collection', needs: ['eggs.collect'], only: 'layer' },
  { key: 'feed', label: 'Feed', needs: ['farm.view'] },
  { key: 'medicine', label: 'Medicine', needs: ['farm.view'] },
  { key: 'vaccine', label: 'Vaccination', needs: ['farm.view'] },
  { key: 'chicks', label: 'Chicks', needs: ['farm.view'], only: 'broiler' },
  { key: 'report', label: 'Report', needs: ['farm.view'] },
  { key: 'farm-report', label: 'Farm Report', needs: ['farm.view'] },
  { key: 'groups', label: 'Flocks', needs: ['farm.manage'] },
  { key: 'farms', label: 'Farms', needs: ['farm.manage'] },
];

@Component({
  selector: 'co-farm',
  standalone: true,
  imports: [FormsModule, MessagesComponent],
  template: `
    @if (modules.length > 1) {
      <div class="co-row" style="margin:0 0 10px">
        @for (m of modules; track m) {
          <button type="button" [class.co-primary]="module === m" (click)="chooseModule(m)">{{ m === 'broiler' ? 'Broiler' : 'Layers' }}</button>
        }
      </div>
    }
    <div class="co-sub">
      @for (v of shownViews(); track v.key) {
        <button type="button" [class.on]="view === v.key" (click)="choose(v.key)">{{ v.key === 'groups' && module === 'layer' ? 'Batches' : v.label }}</button>
      }
    </div>
    <co-messages [screen]="this" (confirm)="confirmVoid(reload)" />

    @if (needsGroup()) {
      <section class="co-card"><div class="co-grid">
        <label>Farm<select [(ngModel)]="unitId" name="unit" (ngModelChange)="pickFarm()"><option [ngValue]="null">Select farm</option>
          @for (u of farms; track u.unitId) { <option [ngValue]="u.unitId">{{ u.name }}</option> }</select></label>
        @if (view !== 'farm-report') {
          <label>{{ module === 'broiler' ? 'Flock' : 'Batch' }}<select [(ngModel)]="groupId" name="group" (ngModelChange)="refresh()">
            <option [ngValue]="null">{{ module === 'broiler' ? 'Select flock' : 'Select batch' }}</option>
            @for (g of groupsOfFarm(); track g.id) { <option [ngValue]="g.id">{{ g.name }}{{ g.status === 'active' ? '' : ' (closed)' }}</option> }
          </select></label>
        }
      </div></section>
    }

    @if (view === 'health' && groupId && sheet) {
      <div class="co-figures">
        <div class="co-figure"><span>Birds left</span><strong>{{ sheet.totals.left ?? '—' }}</strong></div>
        <div class="co-figure"><span>Deaths</span><strong>{{ sheet.totals.deaths }}</strong></div>
        <div class="co-figure"><span>Feed used (bags)</span><strong>{{ milli(sheet.totals.feedBagsMilli) }}</strong></div>
        @if (module === 'broiler') { <div class="co-figure"><span>FCR (higher is better)</span><strong>{{ sheet.totals.fcr ?? '—' }}</strong></div> }
      </div>
      @if (can('farm.record')) {
        <section class="co-card">
          <h2>{{ form.healthDayId ? 'Edit day' : 'Add day' }}</h2>
          <div class="co-grid">
            <label>Day number<input type="number" [(ngModel)]="form.day" name="day" min="1"></label>
            <label>Date<input type="date" [(ngModel)]="form.date" name="date" [max]="today"></label>
            <label>Total birds<input type="number" [(ngModel)]="form.totalBirds" name="totalBirds" min="0"></label>
            <label>Deaths<input type="number" [(ngModel)]="form.mortality" name="mortality" min="0"></label>
            <label>Feed used that day (bags)<input [(ngModel)]="form.feedBags" name="feedBags" inputmode="decimal"></label>
            <label>Average weight (grams)<input [(ngModel)]="form.avgWeight" name="avgWeight" inputmode="decimal"></label>
            @if (module === 'broiler') {
              <label>FCR, only to replace the calculated one<input [(ngModel)]="form.fcrManual" name="fcrManual" inputmode="decimal"></label>
            }
            <label>Notes<input [(ngModel)]="form.notes" name="notes" maxlength="500"></label>
          </div>
          <div class="co-row"><button type="button" class="co-primary" [disabled]="busy" (click)="saveDay()">Save day</button>
            @if (form.healthDayId) { <button type="button" (click)="newDay()">Cancel</button>
              <button type="button" class="co-danger" [disabled]="busy" (click)="saveDay(true)">Remove this day</button> }</div>
        </section>
      }
      <section class="co-card"><div class="co-scroll"><table>
        <tr><th>Day</th><th>Date</th><th class="num">Total birds</th><th class="num">Deaths</th><th class="num">Birds left</th>
          <th class="num">Feed (bags)</th><th class="num">Weight (g)</th><th class="num">{{ module === 'broiler' ? 'FCR' : 'Feed per dozen (kg)' }}</th><th></th></tr>
        @for (r of sheet.rows; track r.healthDayId) {
          <tr><td>{{ r.day }}</td><td>{{ r.date }}</td><td class="num">{{ r.totalBirds }}</td><td class="num">{{ r.mortality }}</td>
            <td class="num">{{ r.left }}</td><td class="num">{{ milli(r.feedBagsMilli) }}</td><td class="num">{{ milli(r.avgWeightMilli) }}</td>
            <td class="num">{{ (module === 'broiler' ? r.fcr : r.feedPerDozen) ?? '' }}</td>
            <td>@if (can('farm.record')) { <button type="button" (click)="editDay(r)">Edit</button> }</td></tr>
        } @empty { <tr><td colspan="9">No days entered yet.</td></tr> }
      </table></div></section>
    }

    @if (view === 'eggs' && groupId) {
      <section class="co-card">
        <h2>Egg Collection</h2>
        <div class="co-grid">
          <label>Date<input type="date" [(ngModel)]="egg.date" name="eggDate" [max]="today"></label>
          <label>Eggs per carton<input type="number" [(ngModel)]="egg.perCarton" name="perCarton" min="30"></label>
        </div>
        @for (g of egg.grades; track g.key) {
          <div class="co-line"><strong>{{ g.label }}</strong>
            <label>Cartons<input type="number" [(ngModel)]="g.cartons" [name]="g.key + 'c'" min="0"></label>
            <label>Trays<input type="number" [(ngModel)]="g.trays" [name]="g.key + 't'" min="0"></label>
            <label>Loose eggs<input type="number" [(ngModel)]="g.loose" [name]="g.key + 'l'" min="0"></label>
            <span class="co-total">{{ eggsOf(g) }} <span>eggs</span></span></div>
        }
        <div class="co-row"><label class="co-check"><input type="checkbox" [(ngModel)]="egg.another" name="another">This is a second collection on this date</label></div>
        <div class="co-row"><button type="button" class="co-primary" [disabled]="busy" (click)="saveEggs()">Save collection</button></div>
        <p class="co-note">Saved eggs go into the central egg stock once. To correct a collection, ask someone allowed to void stock entries.</p>
      </section>
    }

    @if (isSupply() && groupId && supplies) {
      <section class="co-card">
        <h2>Received from Distribution</h2>
        <div class="co-scroll"><table><tr><th>Product</th><th class="num">Net received</th></tr>
          @for (r of supplies.received; track r.productId) { <tr><td>{{ r.name }}</td><td class="num">{{ milli(r.quantityMilli) }} {{ r.baseUnit }}</td></tr> }
          @empty { <tr><td colspan="2">Nothing has been issued yet.</td></tr> }
        </table></div>
        @if (supplies.deliveries.length) {
          <h3>Deliveries</h3>
          <div class="co-scroll"><table><tr><th>Date</th><th>Entry</th><th>Product</th><th class="num">Quantity</th></tr>
            @for (r of supplies.deliveries; track $index) { <tr><td>{{ r.date }}</td><td>{{ kindName(r.kind) }}</td><td>{{ r.name }}</td><td class="num">{{ r.quantity }} {{ r.unit }}</td></tr> }
          </table></div>
        }
        @if (view === 'feed') { <p class="co-total"><span>Feed used (bags)</span> {{ milli(supplies.feedUsedBagsMilli) }}</p>
          <p class="co-note">Feed used is taken from the daily rows in Flock Health, so it is entered only once.</p> }
      </section>
      @if (view === 'medicine' || view === 'vaccine') {
        @if (can('farm.record')) {
          <section class="co-card">
            <h2>{{ view === 'medicine' ? 'Record medicine used' : 'Record vaccination' }}</h2>
            <div class="co-grid">
              <label>Date<input type="date" [(ngModel)]="record.date" name="recordDate" [max]="today"></label>
              <label>Name<input [(ngModel)]="record.item" name="item" maxlength="120"></label>
              <label>Quantity<input [(ngModel)]="record.quantity" name="quantity" inputmode="decimal"></label>
              <label>Unit (dose, ml, g)<input [(ngModel)]="record.unit" name="unitName" maxlength="20"></label>
              <label>Notes<input [(ngModel)]="record.notes" name="recordNotes" maxlength="500"></label>
            </div>
            <div class="co-row"><button type="button" class="co-primary" [disabled]="busy" (click)="saveRecord()">Save record</button></div>
          </section>
        }
        <section class="co-card"><h2>Used</h2><div class="co-scroll"><table>
          <tr><th>Date</th><th>Name</th><th class="num">Quantity</th><th>Notes</th><th></th></tr>
          @for (r of supplies.used; track r.recordId) {
            <tr><td>{{ r.date }}</td><td>{{ r.item }}</td><td class="num">{{ milli(r.quantityMilli) }} {{ r.unit }}</td><td>{{ r.notes }}</td>
              <td>@if (can('farm.record')) { <button type="button" class="co-danger" (click)="askVoid('/farm/records/' + r.recordId + '/remove', r.item)">Remove</button> }</td></tr>
          } @empty { <tr><td colspan="5">Nothing recorded yet.</td></tr> }
        </table></div></section>
      }
    }

    @if (view === 'report' && groupId && report) {
      <section class="co-card">
        <div class="co-row" style="margin-top:0"><button type="button" (click)="printReport()">Print</button></div>
        <div class="co-scroll"><table><tr><th>Figure</th><th class="num">Value</th></tr>
          @for (row of reportRows(); track row[0]) { <tr><td>{{ row[0] }}</td><td class="num">{{ row[1] }}</td></tr> }
        </table></div>
        <p class="co-note">This report shows farm work only. Money and profit are on the office reports.</p>
      </section>
    }
    @if (view === 'farm-report' && unitId && farmReport) {
      <section class="co-card">
        <div class="co-row" style="margin-top:0"><button type="button" (click)="printFarmReport()">Print</button></div>
        <div class="co-scroll"><table>
          <tr>@for (h of farmColumns(); track h) { <th>{{ h }}</th> }</tr>
          @for (row of farmRows(); track $index) { <tr>@for (cell of row; track $index) { <td>{{ cell }}</td> }</tr> }
          @empty { <tr><td colspan="8">Nothing in this farm yet.</td></tr> }
        </table></div>
      </section>
    }

    @if (view === 'groups') {
      <section class="co-card">
        <h2>{{ groupForm.id ? 'Edit' : 'Add' }}</h2>
        <div class="co-grid">
          @if (!groupForm.id) { <label>Farm<select [(ngModel)]="groupForm.unitId" name="groupFarm"><option [ngValue]="null">Select farm</option>
            @for (u of activeFarms(); track u.unitId) { <option [ngValue]="u.unitId">{{ u.name }}</option> }</select></label> }
          <label>{{ module === 'broiler' ? 'Flock name' : 'Batch name' }}<input [(ngModel)]="groupForm.name" name="groupName" maxlength="120"></label>
          <label>Start date<input type="date" [(ngModel)]="groupForm.startDate" name="startDate" [max]="today"></label>
          @if (module === 'layer') {
            <label>Birds placed<input type="number" [(ngModel)]="groupForm.initialBirds" name="initialBirds" min="0"></label>
            <label>Breed<input [(ngModel)]="groupForm.breed" name="breed" maxlength="80"></label>
          }
          @if (groupForm.id) {
            <label>State<select [(ngModel)]="groupForm.status" name="groupStatus"><option value="active">Open</option><option value="closed">Closed</option></select></label>
          }
        </div>
        <div class="co-row"><button type="button" class="co-primary" [disabled]="busy" (click)="saveGroup()">Save</button>
          @if (groupForm.id) { <button type="button" (click)="newGroup()">Cancel</button> }</div>
        <p class="co-note">Closing keeps every record. Nothing is deleted.</p>
      </section>
      <section class="co-card"><div class="co-scroll"><table><tr><th>Name</th><th>Farm</th><th>Start date</th><th>State</th><th></th></tr>
        @for (g of groups; track g.id) { <tr><td>{{ g.name }}</td><td>{{ farmName(g.unitId) }}</td><td>{{ g.startDate }}</td>
          <td>{{ g.status === 'active' ? 'Open' : 'Closed' }}</td><td><button type="button" (click)="editGroup(g)">Edit</button></td></tr> }
        @empty { <tr><td colspan="5">Nothing added yet.</td></tr> }
      </table></div></section>
    }

    @if (view === 'farms') {
      <section class="co-card">
        <h2>{{ farmForm.unitId ? 'Edit farm' : 'Add farm' }}</h2>
        <div class="co-grid">
          <label>Farm name<input [(ngModel)]="farmForm.name" name="farmName" maxlength="120"></label>
          <label>Location<input [(ngModel)]="farmForm.location" name="location" maxlength="200"></label>
          <label>Notes<input [(ngModel)]="farmForm.notes" name="farmNotes" maxlength="500"></label>
          @if (farmForm.unitId) { <label>State<select [(ngModel)]="farmForm.status" name="farmStatus"><option value="active">Active</option><option value="inactive">Not active</option></select></label> }
        </div>
        <div class="co-row"><button type="button" class="co-primary" [disabled]="busy" (click)="saveFarm()">Save farm</button>
          @if (farmForm.unitId) { <button type="button" (click)="newFarm()">Cancel</button> }</div>
      </section>
      <section class="co-card"><div class="co-scroll"><table><tr><th>Farm</th><th>Location</th><th>State</th><th></th></tr>
        @for (u of farms; track u.unitId) { <tr><td>{{ u.name }}</td><td>{{ u.location }}</td><td>{{ u.status === 'active' ? 'Active' : 'Not active' }}</td>
          <td><button type="button" (click)="editFarm(u)">Edit</button></td></tr> }
        @empty { <tr><td colspan="4">No farms yet.</td></tr> }
      </table></div></section>
    }
  `,
})
export class FarmComponent extends CompanyScreen implements OnInit {
  modules: Module[] = [];
  module: Module = 'broiler';
  view = '';
  farms: any[] = [];
  groups: any[] = [];
  unitId: number | null = null;
  groupId: number | null = null;
  sheet: any = null;
  supplies: any = null;
  report: any = null;
  farmReport: any = null;
  form: any = {};
  egg: any = { grades: [] };
  record: any = {};
  groupForm: any = {};
  farmForm: any = {};

  ngOnInit() {
    return this.run(async () => {
      this.modules = (await this.api.get('/farm/modules')).modules;
      this.module = this.modules[0];
      this.view = this.shownViews()[0]?.key ?? '';
      this.resetForms();
      await this.reload();
    });
  }
  shownViews() { return VIEWS.filter(v => this.can(...v.needs) && (!v.only || v.only === this.module)); }
  needsGroup() { return !['', 'groups', 'farms'].includes(this.view); }
  isSupply() { return ['feed', 'medicine', 'vaccine', 'chicks'].includes(this.view); }
  chooseModule(module: Module) {
    this.module = module; this.unitId = this.groupId = null;
    this.view = this.shownViews()[0]?.key ?? '';
    this.resetForms();
    return this.refresh();
  }
  choose(view: string) { this.view = view; this.voiding = null; this.resetForms(); return this.refresh(); }
  refresh() { return this.run(() => this.reload()); }

  activeFarms() { return this.farms.filter(u => u.status === 'active'); }
  groupsOfFarm() { return this.groups.filter(g => g.unitId === this.unitId); }
  farmName(unitId: number) { return this.farms.find(u => u.unitId === unitId)?.name ?? ''; }
  group() { return this.groups.find(g => g.id === this.groupId); }
  pickFarm() { this.groupId = this.groupsOfFarm().find(g => g.status === 'active')?.id ?? null; return this.refresh(); }
  private get target() { return `${this.module === 'broiler' ? 'flockId' : 'batchId'}=${this.groupId}`; }
  private get targetBody() { return this.module === 'broiler' ? { flockId: this.groupId } : { batchId: this.groupId }; }

  reload = async () => {
    this.sheet = this.supplies = this.report = this.farmReport = null;
    if (this.can('farm.view')) {
      const o = await this.api.get('/farm/overview?module=' + this.module);
      this.farms = o.farms; this.groups = o.groups;
    } else {
      // A login that may only collect eggs still needs the names to choose from.
      const l = await this.api.get('/lookups');
      this.farms = l.farms.filter((u: any) => u.module === this.module).map((u: any) => ({ ...u, status: 'active' }));
      this.groups = l.batches.map((b: any) => ({ ...b, id: b.batchId }));
    }
    if (this.view === 'farm-report' && this.unitId) this.farmReport = await this.api.get('/farm/farm-report?unitId=' + this.unitId);
    if (!this.groupId) return;
    if (this.view === 'health') { this.sheet = await this.api.get('/farm/health?' + this.target); this.newDay(); }
    if (this.isSupply()) this.supplies = await this.api.get(`/farm/supplies?${this.target}&category=${this.view}`);
    if (this.view === 'report') this.report = (await this.api.get('/farm/report?' + this.target)).report;
  };

  private resetForms() { this.newFarm(); this.newGroup(); this.resetEgg(); this.resetRecord(); this.newDay(); }

  // ── Daily health ──
  newDay() {
    const last = this.sheet?.rows.at(-1);
    this.form = { healthDayId: null, day: last ? last.day + 1 : 1, date: this.today,
      totalBirds: last ? last.left : (this.module === 'layer' ? this.group()?.initialBirds ?? null : null),
      mortality: 0, feedBags: '', avgWeight: '', fcrManual: '', notes: '' };
  }
  editDay(r: any) {
    const text = (v: number) => v ? this.milli(v) : '';
    this.form = { ...r, date: r.date ?? '', feedBags: text(r.feedBagsMilli), avgWeight: text(r.avgWeightMilli),
      fcrManual: r.fcrManualMilli === null ? '' : this.milli(r.fcrManualMilli) };
  }
  saveDay(remove = false) {
    return this.run(async () => {
      const f = this.form;
      if (remove) await this.api.put('/farm/health/' + f.healthDayId, { version: f.version, remove: true });
      else {
        this.require(Number.isInteger(f.day) && f.day > 0, 'Enter the day number.');
        this.require(Number.isInteger(f.totalBirds), 'Enter the total birds.');
        const body: any = { day: f.day, totalBirds: f.totalBirds, mortality: f.mortality || 0, feedBags: String(f.feedBags).trim(),
          avgWeight: String(f.avgWeight).trim(), notes: f.notes };
        if (f.date) body.date = f.date;
        if (this.module === 'broiler' && String(f.fcrManual).trim()) body.fcrManual = String(f.fcrManual).trim();
        if (f.healthDayId) await this.api.put('/farm/health/' + f.healthDayId, { ...body, version: f.version });
        else await this.api.post('/farm/health', { ...this.targetBody, ...body });
      }
      await this.reload();
    }, remove ? 'Day removed. It stays in the history.' : 'Saved.');
  }

  // ── Eggs ──
  resetEgg() {
    this.egg = { date: this.egg.date || this.today, perCarton: this.egg.perCarton || 360, another: false, requestId: this.newId(),
      grades: EGG_GRADES.map(g => ({ ...g, cartons: null, trays: null, loose: null })) };
  }
  eggsOf(g: any) { return (g.cartons || 0) * (this.egg.perCarton || 360) + (g.trays || 0) * 30 + (g.loose || 0); }
  saveEggs() {
    return this.run(async () => {
      this.require(this.unitId && this.groupId, 'Choose the farm and batch.');
      const lines = this.egg.grades.filter((g: any) => this.eggsOf(g))
        .map((g: any) => ({ grade: g.key, cartons: g.cartons || 0, trays: g.trays || 0, loose: g.loose || 0 }));
      this.require(lines.length, 'Enter at least one carton, tray or egg.');
      await this.api.post('/stock/documents', { kind: 'egg_collection', date: this.egg.date, requestId: this.egg.requestId,
        eggsPerCarton: this.egg.perCarton || 360, tags: { unitId: this.unitId, batchId: this.groupId }, lines,
        ...(this.egg.another ? { another: true } : {}) });
      this.resetEgg();
    }, 'Eggs saved.');
  }

  // ── Medicine and vaccine ──
  resetRecord() { this.record = { date: this.today, item: '', quantity: '', unit: '', notes: '', requestId: this.newId() }; }
  saveRecord() {
    return this.run(async () => {
      const r = this.record;
      this.require(r.item.trim() && String(r.quantity).trim() && r.unit.trim(), 'Enter the name, quantity and unit.');
      await this.api.post('/farm/records', { ...this.targetBody, category: this.view, date: r.date, item: r.item,
        quantity: String(r.quantity).trim(), unit: r.unit, notes: r.notes, requestId: r.requestId });
      this.resetRecord();
      await this.reload();
    }, 'Saved.');
  }

  // ── Reports ──
  private show(value: any) { return value === null || value === undefined ? '—' : String(value); }
  reportRows(): [string, string][] {
    const r = this.report;
    const rows: [string, string][] = [['Name', r.name], ['Start date', r.startDate], ['State', r.status === 'active' ? 'Open' : 'Closed'],
      ['Days entered', this.show(r.days)], ['Birds placed', this.show(this.module === 'layer' ? r.initialBirds : r.placed)],
      ['Deaths', this.show(r.deaths)], ['Birds left', this.show(this.module === 'layer' ? r.hensLeft : r.left)],
      ['Feed used (bags)', this.milli(r.feedBagsMilli)], ['Latest average weight (g)', r.avgWeightMilli ? this.milli(r.avgWeightMilli) : '—']];
    if (this.module === 'broiler') rows.push(['FCR (higher is better)', this.show(r.fcr)], ['Bird weight sold (kg)', this.milli(r.birdWeightSoldMilli)]);
    else {
      rows.push(['Hens sold', this.show(r.hensSold)], ['Eggs collected', this.show(r.eggsCollected)], ['Feed per dozen (kg)', this.show(r.feedPerDozen)]);
      for (const g of EGG_GRADES) rows.push([g.label, this.show(r.eggs[g.key] ?? 0)]);
    }
    for (const x of r.received) rows.push([`Received: ${x.name}`, `${this.milli(x.quantityMilli)} ${x.baseUnit}`]);
    for (const x of r.used) rows.push([`Used: ${x.item} (${x.date})`, `${this.milli(x.quantityMilli)} ${x.unit}`]);
    return rows;
  }
  farmColumns() {
    return ['Name', 'State', 'Birds placed', 'Deaths', 'Birds left', 'Feed (bags)',
      ...(this.farmReport?.module === 'layer' ? ['Eggs collected', 'Feed per dozen (kg)'] : ['FCR'])];
  }
  farmRows(): string[][] {
    const layer = this.farmReport.module === 'layer';
    return this.farmReport.groups.map((g: any) => [g.name, g.status === 'active' ? 'Open' : 'Closed',
      this.show(layer ? g.initialBirds : g.placed), this.show(g.deaths), this.show(layer ? g.hensLeft : g.left), this.milli(g.feedBagsMilli),
      ...(layer ? [this.show(g.eggsCollected), this.show(g.feedPerDozen)] : [this.show(g.fcr)])]);
  }
  printReport() {
    printDocument({ business: this.businessName, title: 'Farm work report', facts: [['Farm', this.farmName(this.unitId!)], ['Printed on', this.today]],
      columns: ['Figure', 'Value'], rows: this.reportRows() });
  }
  printFarmReport() {
    printDocument({ business: this.businessName, title: 'Farm Report', facts: [['Farm', this.farmReport.farm], ['Printed on', this.today]],
      columns: this.farmColumns(), rows: this.farmRows() });
  }

  // ── Farms, flocks and batches ──
  newFarm() { this.farmForm = { unitId: null, name: '', location: '', notes: '', status: 'active' }; }
  editFarm(u: any) { this.farmForm = { ...u }; }
  saveFarm() {
    return this.run(async () => {
      const f = this.farmForm;
      this.require(f.name.trim(), 'Enter the farm name.');
      const body = { name: f.name, location: f.location, notes: f.notes };
      if (f.unitId) await this.api.put('/farm/farms/' + f.unitId, { ...body, status: f.status });
      else await this.api.post('/farm/farms', { module: this.module, ...body });
      this.newFarm();
      await this.reload();
    }, 'Saved.');
  }
  newGroup() { this.groupForm = { id: null, unitId: null, name: '', startDate: this.today, initialBirds: null, breed: '', status: 'active', endDate: null }; }
  editGroup(g: any) { this.groupForm = { ...g, breed: g.breed ?? '', status: g.status === 'active' ? 'active' : 'closed' }; }
  saveGroup() {
    return this.run(async () => {
      const g = this.groupForm, path = this.module === 'broiler' ? '/farm/flocks' : '/farm/batches';
      this.require(g.name.trim() && g.startDate, 'Enter the name and start date.');
      const body: any = { name: g.name, startDate: g.startDate };
      if (this.module === 'layer') {
        body.initialBirds = this.require(Number.isInteger(g.initialBirds) ? g.initialBirds + 1 : null, 'Enter the number of birds.') - 1;
        body.breed = g.breed;
      }
      if (g.id) await this.api.put(`${path}/${g.id}`, { ...body, status: g.status, ...(g.status === 'closed' && g.endDate ? { endDate: g.endDate } : {}) });
      else await this.api.post(path, { unitId: this.require(g.unitId, 'Choose the farm.'), ...body });
      this.newGroup();
      await this.reload();
    }, 'Saved.');
  }
}

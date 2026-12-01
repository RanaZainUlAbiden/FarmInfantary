import { Component, EventEmitter, Input, Output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { CompanyScreen } from './company-screen';

/** The result of the last action, and the "why are you voiding this?" box. */
@Component({
  selector: 'co-messages',
  standalone: true,
  imports: [FormsModule],
  template: `
    @if (screen.error) { <p class="co-error" role="alert">{{ screen.error }}</p> }
    @if (screen.message) { <p class="co-ok" role="status">{{ screen.message }}</p> }
    @if (screen.voiding; as v) {
      <div class="co-card co-void">
        <h2>Void entry {{ v.label }}</h2>
        <label>Reason for voiding
          <input [(ngModel)]="v.reason" maxlength="500" name="voidReason">
        </label>
        <div class="co-row">
          <button type="button" class="co-danger" [disabled]="screen.busy" (click)="confirm.emit()">Void this entry</button>
          <button type="button" (click)="screen.voiding = null">Cancel</button>
        </div>
      </div>
    }
  `,
})
export class MessagesComponent {
  @Input({ required: true }) screen!: CompanyScreen;
  @Output() confirm = new EventEmitter<void>();
}

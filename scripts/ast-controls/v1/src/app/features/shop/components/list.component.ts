import { ChangeDetectionStrategy, Component, computed, input, signal } from '@angular/core';

@Component({
  selector: 'app-list',
  standalone: true,
  templateUrl: './list.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ListComponent {
  readonly rows = input<{ id: number; name: string; html: string }[]>([]);
  readonly query = signal('');
  readonly count = computed(() => this.rows().length);
  items: { id: number; name: string }[] = [];
  trackId(_: number, row: { id: number }): number { return row.id; }
  expensive(row: { name: string }): string { return row.name.split('').sort().join(''); }
  save(): void { this.query.set(''); }
}

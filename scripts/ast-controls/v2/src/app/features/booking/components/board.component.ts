import { ChangeDetectionStrategy, Component, computed, signal } from '@angular/core';

@Component({
  selector: 'app-board',
  templateUrl: './board.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class BoardComponent {
  readonly open = signal(false);
  readonly rows = signal<{ id: string; label: string; done: boolean }[]>([]);
  readonly visible = computed(() => this.rows().filter((r) => r.done));
  readonly days = ['Mon', 'Tue'];
  tasks: { id: string; label: string }[] = [];
  bio = '';
  byId = (_: number, t: { id: string }) => t.id;
  colour(id: string): string { return id.length > 2 ? 'red' : 'blue'; }
  show(html: string): void { this.bio = html; }
  toggle(): void { this.open.update((v) => !v); }
}

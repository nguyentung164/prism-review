import { ChangeDetectionStrategy, Component, effect, linkedSignal, signal, untracked } from '@angular/core';

@Component({
  selector: 'app-effects',
  standalone: true,
  template: '',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class EffectsComponent {
  readonly source = signal(1);
  readonly mirror = signal(0);
  readonly linked = linkedSignal(() => this.source());
  readonly cache = new Map<string, number>();
  constructor() {
    effect(() => { localStorage.setItem('n', String(this.source())); });
    effect(() => { this.cache.set('n', this.source()); });
    effect(() => { this.mirror.set(this.source() * 2); }); //! ng-effect-signal-write
  }
  reset(): void { this.mirror.set(0); }
}

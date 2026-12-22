import { ChangeDetectionStrategy, Component, DestroyRef, effect, inject, model, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { DomSanitizer } from '@angular/platform-browser';
import type { HttpClient } from '@angular/common/http';
import { SlotStore } from '../services/slot.store';

type AnyRecord = Record<string, unknown>;
declare const logger: { log(value: unknown): void };

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-summary',
  template: `
    <h2>{{ title() }}</h2>
    @for (slot of slots(); track slot) { <b>{{ slot }}</b> }
    <em>{{ describe(slots()) }}</em> <!--! ng-template-method-call -->
    <p [innerHTML]="note()"></p> <!--! ng-xss-innerhtml -->
  `,
})
export class SummaryComponent {
  private readonly store = inject(SlotStore);
  private readonly sanitizer = inject(DomSanitizer);
  private readonly destroyRef = inject(DestroyRef);
  readonly title = model('');
  readonly note = signal('');
  readonly slots = signal<number[]>([]);
  readonly total = signal(0);
  readonly many = 'Too many: any of them';
  readonly icon = this.sanitizer.bypassSecurityTrustHtml('<svg></svg>');
  private readonly seen = new Set<number>();
  private readonly bag: AnyRecord = {};

  constructor() {
    effect(() => { this.seen.add(this.slots().length); });
    effect(() => { document.title = this.title(); });
    effect(() => { this.total.set(this.slots().length); }); //! ng-effect-signal-write
    effect(() => {
      const next = this.slots().length;
      this.total.update(() => next); //! ng-effect-signal-write
    });
  }

  describe(rows: number[]): string { return rows.map(String).join(','); }

  watch(): void {
    this.store.slots$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((n) => {
      this.load(n);
      logger.log(n);
    });
  }

  render(el: HTMLElement, html: string): void {
    el.textContent = html;
    el.innerHTML = '';
    el.innerHTML = '<b>ready</b>';
    el.innerHTML = html; //! ng-xss-innerhtml
    this.note.set(this.sanitizer.bypassSecurityTrustHtml(html) as string); //! ng-xss-innerhtml
  }

  private load(n: number): void {
    this.store.fetch(n).pipe(takeUntilDestroyed(this.destroyRef)).subscribe((v) => this.total.set(v));
  }

  convert(...args: any[]): AnyRecord { //! ts-explicit-any-or-ignore
    const fallback = <any>args[0]; //! ts-explicit-any-or-ignore
    const known: { any?: boolean } = { any: Boolean(fallback) };
    return { ...this.bag, known };
  }

  assertType(): void {
    // @ts-expect-error the store rejects strings on purpose
    this.store.fetch('x');
    window.console.log('debug'); //! ts-console-log
  }
}

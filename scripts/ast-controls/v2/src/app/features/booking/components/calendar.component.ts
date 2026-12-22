import { AfterViewInit, ChangeDetectionStrategy, Component, DestroyRef, ElementRef, OnInit, inject, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormBuilder } from '@angular/forms';
import { NavigationEnd, Router } from '@angular/router';
import { EMPTY, ReplaySubject, Subject, combineLatest, concat, debounceTime, filter, first, fromEvent, interval, map, mergeWith, of, race, shareReplay, take, tap, timer } from 'rxjs';
import { SlotStore } from '../services/slot.store';

@Component({
  selector: 'app-calendar',
  template: '<canvas #surface></canvas>',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CalendarComponent implements OnInit, AfterViewInit {
  private readonly store = inject(SlotStore);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);
  private readonly fb = inject(FormBuilder);
  private readonly surface = viewChild.required<ElementRef<HTMLCanvasElement>>('surface');
  readonly form = this.fb.group({ day: [''] });
  private readonly clicks$ = new Subject<number>();
  private readonly shared$ = new ReplaySubject<number>(1);
  private readonly live$ = this.store.slots$.pipe(takeUntilDestroyed());
  picked = 0;

  constructor() {
    this.store.slots$.pipe(takeUntilDestroyed()).subscribe((n) => (this.picked = n));
    const sub = this.store.slots$.subscribe((n) => (this.picked = n));
    this.destroyRef.onDestroy(() => sub.unsubscribe());
    this.store.register(this.shared$);
  }

  ngOnInit(): void {
    this.live$.subscribe((n) => (this.picked = n));
    this.store.slots$.pipe(first()).subscribe((n) => (this.picked = n));
    this.store.slots$
      .pipe(
        map((n) => n + 1),
        tap((n) => (this.picked = n)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe();
    const once$ = timer(10);
    once$.subscribe(() => (this.picked = 1));
    combineLatest([of(1), once$]).subscribe(([n]) => (this.picked = n));
    concat(of(1), EMPTY, timer(5)).subscribe((n) => (this.picked = n));
    combineLatest({ a: of(1), b: of(2) }).subscribe(({ a }) => (this.picked = a));
    this.clicks$.pipe(debounceTime(50), map((n) => n * 2)).subscribe((n) => (this.picked = n)); //! ng-rxjs-subscribe-leak:medium
    this.shared$.subscribe((n) => (this.picked = n)); //! ng-rxjs-subscribe-leak:critical
    combineLatest([of(1), interval(100)]).subscribe(([n]) => (this.picked = n)); //! ng-rxjs-subscribe-leak
    race(timer(10), interval(100)).subscribe((n) => (this.picked = n)); //! ng-rxjs-subscribe-leak
    of(1).pipe(mergeWith(interval(1000))).subscribe((n) => (this.picked = n)); //! ng-rxjs-subscribe-leak
    this.form.valueChanges.subscribe(() => (this.picked = 0)); //! ng-rxjs-subscribe-leak:medium
    this.router.events.pipe(filter((e) => e instanceof NavigationEnd)).subscribe(() => (this.picked = 0)); //! ng-rxjs-subscribe-leak:critical
    this.store.slots$.pipe(shareReplay(1)).subscribe((n) => (this.picked = n)); //! ng-rxjs-subscribe-leak:critical
    this.store.slots$.pipe(take(1), mergeWith(this.store.slots$)).subscribe((n) => (this.picked = n)); //! ng-rxjs-subscribe-leak
  }

  ngAfterViewInit(): void {
    fromEvent(this.surface().nativeElement, 'click')
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.clicks$.next(1));
  }
}

import { ChangeDetectionStrategy, Component, DestroyRef, OnDestroy, inject } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { FormControl } from '@angular/forms';
import { ActivatedRoute } from '@angular/router';
import { BehaviorSubject, Subject, Subscription, firstValueFrom, forkJoin, from, fromEvent, interval, merge, of, switchMap, take, takeUntil, takeWhile, timer } from 'rxjs';
import { StockFeed } from '../services/stock-feed.service';

@Component({
  selector: 'app-streams',
  standalone: true,
  template: '',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class StreamsComponent implements OnDestroy {
  private readonly feed = inject(StockFeed);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);
  private readonly owned$ = new BehaviorSubject<number[]>([]);
  private readonly stop$ = new Subject<void>();
  private readonly name = new FormControl('');
  private readonly bag = new Subscription();
  private manual?: Subscription;
  readonly level = toSignal(this.feed.levels$, { initialValue: 0 });
  last = 0;

  safe(): void {
    this.feed.levels$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((n) => (this.last = n));
    interval(1000).pipe(take(3)).subscribe((n) => (this.last = n));
    timer(200).subscribe(() => (this.last = 0));
    of(1, 2).subscribe((n) => (this.last = n));
    from([1, 2]).subscribe((n) => (this.last = n));
    forkJoin([of(1), of(2)]).subscribe(([n]) => (this.last = n));
    this.feed.levels$.pipe(takeUntil(this.stop$)).subscribe((n) => (this.last = n));
    this.bag.add(this.feed.levels$.subscribe((n) => (this.last = n)));
    this.manual = this.feed.levels$.subscribe((n) => (this.last = n));
    void firstValueFrom(this.feed.levels$);
  }

  ownedOnly(): void {
    this.owned$.subscribe((rows) => (this.last = rows.length)); //! ng-rxjs-subscribe-leak:medium
  }

  unsafe(): void {
    this.feed.levels$.subscribe((n) => (this.last = n)); //! ng-rxjs-subscribe-leak:critical
    interval(1000).subscribe((n) => (this.last = n)); //! ng-rxjs-subscribe-leak:critical
    fromEvent(window, 'resize').subscribe(() => (this.last = 0)); //! ng-rxjs-subscribe-leak:critical
    this.route.queryParams.subscribe(() => (this.last = 1)); //! ng-rxjs-subscribe-leak:medium
    this.owned$.pipe(switchMap(() => this.feed.levels$)).subscribe((n) => (this.last = n)); //! ng-rxjs-subscribe-leak:critical
    merge(this.owned$, this.feed.levels$).subscribe(() => (this.last = 2)); //! ng-rxjs-subscribe-leak
    this.feed.levels$.pipe(takeUntilDestroyed(this.destroyRef), switchMap(() => this.feed.levels$)).subscribe((n) => (this.last = n)); //! ng-rxjs-subscribe-leak:critical
    interval(50).pipe(takeWhile(() => this.last > 0)).subscribe((n) => (this.last = n)); //! ng-rxjs-subscribe-leak
  }

  ngOnDestroy(): void {
    this.stop$.next();
    this.bag.unsubscribe();
    this.manual?.unsubscribe();
  }
}

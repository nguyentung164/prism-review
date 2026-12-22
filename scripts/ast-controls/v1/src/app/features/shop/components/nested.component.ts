import { ChangeDetectionStrategy, Component, DestroyRef, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { switchMap } from 'rxjs';
import { StockFeed } from '../services/stock-feed.service';

@Component({
  selector: 'app-nested',
  standalone: true,
  template: '',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class NestedComponent {
  private readonly feed = inject(StockFeed);
  private readonly destroyRef = inject(DestroyRef);
  total = 0;

  flat(): void {
    this.feed.levels$
      .pipe(switchMap(() => this.feed.levels$), takeUntilDestroyed(this.destroyRef))
      .subscribe((n) => (this.total = n));
    this.feed.levels$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((n) => (this.total = n));
    this.feed.levels$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((n) => (this.total += n));
  }

  nested(): void {
    this.feed.levels$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => {
      this.feed.levels$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((n) => (this.total = n)); //! ng-nested-subscribe
    });
  }

  handlers(): void {
    this.feed.levels$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        if (this.total > 1) {
          this.feed.levels$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((n) => (this.total = n)); //! ng-nested-subscribe
        }
      },
    });
  }
}

import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { BehaviorSubject } from 'rxjs';

@Injectable({ providedIn: 'root' })
export class StockFeed {
  private readonly http = inject(HttpClient);
  readonly levels$ = new BehaviorSubject(0);
  warm(): void {
    this.http.get<number>('/api/level').subscribe((n) => this.levels$.next(n));
  }
}

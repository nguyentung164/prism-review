import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, ReplaySubject, Subject } from 'rxjs';

@Injectable({ providedIn: 'root' })
export class SlotStore {
  private readonly http = inject(HttpClient);
  private readonly sinks: Subject<number>[] = [];
  readonly slots$ = new ReplaySubject<number>(1);
  register(sink: Subject<number>): void { this.sinks.push(sink); }
  fetch(id: number): Observable<number> { return this.http.get<number>('/api/slots/' + id); }
  start(): void { this.fetch(1).subscribe((n) => this.slots$.next(n)); }
}

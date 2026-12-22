import { HttpClient } from '@angular/common/http';
import { Component, inject } from '@angular/core';

@Component({ //! ng-missing-onpush
  selector: 'app-plain',
  standalone: true,
  templateUrl: './plain.component.html',
})
export class PlainComponent {
  private readonly http = inject(HttpClient); //! ng-component-direct-http
  load() { return this.http.get<number[]>('/api/rows'); }
}

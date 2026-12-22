import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component } from '@angular/core';

const SHARED = { standalone: true, changeDetection: ChangeDetectionStrategy.OnPush };

@Component({ ...SHARED, selector: 'app-shared-meta', template: '' })
export class SharedMetaComponent {}

@Component({ selector: 'app-default', template: '', changeDetection: ChangeDetectionStrategy.Default }) //! ng-missing-onpush
export class DefaultComponent {
  constructor(private readonly client: HttpClient) {} //! ng-component-direct-http
}

export class PlainHelper {
  constructor(readonly client: HttpClient) {}
}

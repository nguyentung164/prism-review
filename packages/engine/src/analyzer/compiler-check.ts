import { execFile as execFileCb, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { Minimatch } from 'minimatch';
import ts from 'typescript';
import type { AngularUnit, BlastRadiusCaller, CompilerCheckSummary, CompilerDiagnostic, ParsedFileDiff } from '@prism/shared';
import { sortBlastRadiusCallers } from './blast-radius.js';

export interface RunCompilerCheckOptions {
  onComparedDiagnostics?: (diagnostics: ParsedDiagnostic[], program?: ts.Program) => void;
  onHeadProgram?: (program: ts.Program) => void;
  headRef?: string;
  baseRef?: string;
  isWorkingTree?: boolean;
}

const execFile = promisify(execFileCb);

const COMPILER_TIMEOUT_MS = 25_000;
const COMPILER_MAX_BUFFER = 8 * 1024 * 1024;
const DIAGNOSTIC_LINE_RE = /^(.+?)\((\d+),(\d+)\):\s+error\s+([A-Z]+\d+):\s+(.+)$/;

const CALL_SIGNATURE_TS_CODES = new Set(['TS2554', 'TS2555', 'TS2769']);
const IMPORT_MEMBER_TS_CODES = new Set(['TS2305', 'TS2307', 'TS2614', 'TS2724']);
const PROPERTY_MISSING_TS_CODES = new Set(['TS2339', 'TS2551']);
const TYPE_ASSIGN_TS_CODES = new Set(['TS2345', 'TS2322', 'TS2741', 'TS2353']);

const HIGH_PRIORITY_TS_CODES = new Set([
  'TS2554',
  'TS2555',
  'TS2345',
  'TS2339',
  'TS2305',
  'TS2307',
]);

const MEDIUM_PRIORITY_TS_CODES = new Set([
  'TS2322',
  'TS2769',
  'TS2741',
  'TS2614',
  'TS2724',
]);

/** Ignored ONLY when local node_modules is absent (Strategy B synthetic/lightweight check). */
const MISSING_LIB_NOISE_CODES = new Set([2307, 2304, 2503]);

const VIRTUAL_SHIM_BASENAME = '__prism_angular_shims__.d.ts';
const VIRTUAL_ANGULAR_ONLY_SHIM_CONTENT = `
declare module '@angular/core' {
  export type ProviderToken<T> = abstract new (...args: any[]) => T;
  export type Type<T = any> = new (...args: any[]) => T;
  export type Provider = any;
  export type EnvironmentProviders = any;
  export interface ApplicationConfig {
    providers: Array<Provider | EnvironmentProviders>;
  }
  export function mergeApplicationConfig(...configs: ApplicationConfig[]): ApplicationConfig;
  export function provideZoneChangeDetection(config?: any): EnvironmentProviders;
  export function provideZonelessChangeDetection(): EnvironmentProviders;
  export function provideExperimentalZonelessChangeDetection(): EnvironmentProviders;
  export function provideAppInitializer(initializerFn: () => any): EnvironmentProviders;
  export function isDevMode(): boolean;
  export const APP_INITIALIZER: InjectionToken<readonly (() => any)[]>;
  export class InjectionToken<T = any> {
    constructor(desc: string, options?: any);
  }
  export class HostAttributeToken {
    constructor(attributeName: string);
  }
  export function inject<T>(token: ProviderToken<T>, options?: any): T;
  export function inject<T = any>(token: any, options?: any): T;
  export class Injector {
    static create(options: any): Injector;
    get<T>(token: ProviderToken<T>, notFoundValue?: T, flags?: any): T;
    get(token: any, notFoundValue?: any): any;
  }
  export class EnvironmentInjector extends Injector {
    runInContext<ReturnT>(fn: () => ReturnT): ReturnT;
    destroy(): void;
  }
  export function createEnvironmentInjector(providers: Array<Provider | EnvironmentProviders>, parent: EnvironmentInjector, debugName?: string | null): EnvironmentInjector;
  export function runInInjectionContext<ReturnT>(injector: Injector, fn: () => ReturnT): ReturnT;
  export function makeEnvironmentProviders(providers: any[]): EnvironmentProviders;
  export function forwardRef(forwardRefFn: () => any): any;
  export function Injectable(meta?: any): ClassDecorator;
  export function Component(meta?: any): ClassDecorator;
  export function Directive(meta?: any): ClassDecorator;
  export function Pipe(meta?: any): ClassDecorator;
  export function NgModule(meta?: any): ClassDecorator;
  export function Input(alias?: any): PropertyDecorator;
  export function Output(alias?: any): PropertyDecorator;
  export function HostBinding(hostPropertyName?: string): PropertyDecorator;
  export function HostListener(eventName: string, args?: string[]): MethodDecorator;
  export function ViewChild(selector: any, opts?: any): PropertyDecorator;
  export function ViewChildren(selector: any, opts?: any): PropertyDecorator;
  export function ContentChild(selector: any, opts?: any): PropertyDecorator;
  export function ContentChildren(selector: any, opts?: any): PropertyDecorator;
  export function Inject(token: any): ParameterDecorator & PropertyDecorator;
  export function Optional(): ParameterDecorator & PropertyDecorator;
  export function Self(): ParameterDecorator & PropertyDecorator;
  export function SkipSelf(): ParameterDecorator & PropertyDecorator;
  export function Host(): ParameterDecorator & PropertyDecorator;
  export function Attribute(attributeName: string): ParameterDecorator;

  export interface Signal<T> {
    (): T;
  }
  export interface WritableSignal<T> extends Signal<T> {
    set(value: T): void;
    update(updateFn: (value: T) => T): void;
    asReadonly(): Signal<T>;
  }
  export interface InputSignal<T> extends Signal<T> {}
  export interface InputSignalWithTransform<T, TransformT> extends InputSignal<T> {}
  export interface ModelSignal<T> extends WritableSignal<T> {}
  export interface OutputEmitterRef<T> {
    emit(value: T): void;
    subscribe(callback: (value: T) => void): { unsubscribe(): void };
  }
  export interface EffectRef {
    destroy(): void;
  }
  export type EffectCleanupFn = () => void;
  export type EffectCleanupRegisterFn = (cleanupFn: EffectCleanupFn) => void;
  export interface CreateEffectOptions {
    injector?: Injector;
    manualCleanup?: boolean;
    allowSignalWrites?: boolean;
  }

  export function signal<T>(initialValue: T, options?: any): WritableSignal<T>;
  export function computed<T>(computation: () => T, options?: any): Signal<T>;
  export function effect(
    effectFn: (onCleanup: EffectCleanupRegisterFn) => void,
    options?: CreateEffectOptions,
  ): EffectRef;
  export function untracked<T>(nonReactiveReadsFn: () => T): T;
  export function linkedSignal<D = any>(computation: () => D, options?: any): WritableSignal<D>;
  export function linkedSignal<S = any, D = any>(options: any): WritableSignal<D>;
  export function resource<T = any, R = any>(options: any): any;

  export interface InputFunction {
    <T = any>(): InputSignal<T | undefined>;
    <T>(initialValue: T, opts?: any): InputSignal<T>;
    <T, TransformT>(
      initialValue: T,
      opts: { alias?: string; transform: (v: TransformT) => T; debugName?: string },
    ): InputSignalWithTransform<T, TransformT>;
    <T, TransformT = T>(initialValue?: T, opts?: any): InputSignalWithTransform<T, TransformT>;
    required<T>(opts?: any): InputSignal<T>;
    required<T, TransformT>(
      opts: { alias?: string; transform: (v: TransformT) => T; debugName?: string },
    ): InputSignalWithTransform<T, TransformT>;
    required<T, TransformT = T>(opts?: any): InputSignalWithTransform<T, TransformT>;
  }
  export const input: InputFunction;

  export function output<T = void>(opts?: any): OutputEmitterRef<T>;

  export interface ModelFunction {
    <T = any>(): ModelSignal<T | undefined>;
    <T>(initialValue: T, opts?: any): ModelSignal<T>;
    required<T>(opts?: any): ModelSignal<T>;
  }
  export const model: ModelFunction;

  export interface QuerySignalFn {
    <T = any>(locator: any, opts?: any): Signal<T | undefined>;
    required<T = any>(locator: any, opts?: any): Signal<T>;
  }
  export const viewChild: QuerySignalFn;
  export const contentChild: QuerySignalFn;
  export function viewChildren<T = any>(locator: any, opts?: any): Signal<readonly T[]>;
  export function contentChildren<T = any>(locator: any, opts?: any): Signal<readonly T[]>;

  export enum ChangeDetectionStrategy {
    OnPush = 0,
    Default = 1,
  }
  export enum ViewEncapsulation {
    Emulated = 0,
    None = 2,
    ShadowDom = 3,
  }
  export enum SecurityContext {
    NONE = 0,
    HTML = 1,
    STYLE = 2,
    SCRIPT = 3,
    URL = 4,
    RESOURCE_URL = 5,
  }
  export class DestroyRef {
    onDestroy(callback: () => void): () => void;
  }
  export class PendingTasks {
    add(): () => void;
    run<T>(fn: () => Promise<T>): Promise<T>;
  }
  export class ChangeDetectorRef {
    markForCheck(): void;
    detach(): void;
    detectChanges(): void;
    checkNoChanges(): void;
    reattach(): void;
  }
  export class ElementRef<T = any> {
    nativeElement: T;
  }
  export class TemplateRef<C = any> {
    elementRef: ElementRef;
  }
  export class ComponentRef<C = any> {
    instance: C;
    location: ElementRef;
    changeDetectorRef: ChangeDetectorRef;
    setInput(name: string, value: unknown): void;
    destroy(): void;
  }
  export class EmbeddedViewRef<C = any> {
    context: C;
    rootNodes: any[];
    destroy(): void;
  }
  export class ViewContainerRef {
    clear(): void;
    createComponent<C>(componentType: any, options?: any): ComponentRef<C>;
    createEmbeddedView<C>(templateRef: TemplateRef<C>, context?: C): EmbeddedViewRef<C>;
  }
  export class Renderer2 {
    [key: string]: any;
  }
  export class NgZone {
    run<T>(fn: (...args: any[]) => T): T;
    runOutsideAngular<T>(fn: (...args: any[]) => T): T;
  }
  export class ApplicationRef {
    tick(): void;
  }
  export class ErrorHandler {
    handleError(error: any): void;
  }
  export class EventEmitter<T = any> {
    constructor(isAsync?: boolean);
    emit(value?: T): void;
    subscribe(next?: any, error?: any, complete?: any): any;
  }
  export interface SimpleChange {
    previousValue: any;
    currentValue: any;
    firstChange: boolean;
    isFirstChange(): boolean;
  }
  export type SimpleChanges = { [propName: string]: SimpleChange };
  export interface OnInit {
    ngOnInit(): void;
  }
  export interface OnDestroy {
    ngOnDestroy(): void;
  }
  export interface OnChanges {
    ngOnChanges(changes: SimpleChanges): void;
  }
  export interface AfterViewInit {
    ngAfterViewInit(): void;
  }
  export interface AfterViewChecked {
    ngAfterViewChecked(): void;
  }
  export interface AfterContentInit {
    ngAfterContentInit(): void;
  }
  export interface AfterContentChecked {
    ngAfterContentChecked(): void;
  }
  export interface DoCheck {
    ngDoCheck(): void;
  }
  export interface PipeTransform {
    transform(value: any, ...args: any[]): any;
  }
  export function afterNextRender(callback: any, options?: any): any;
  export function afterRender(callback: any, options?: any): any;
  export function afterEveryRender(callback: any, options?: any): any;
  export function booleanAttribute(value: unknown): boolean;
  export function numberAttribute(value: unknown, fallbackValue?: number): number;
  export class TransferState {
    get<T>(key: any, defaultValue: T): T;
    set<T>(key: any, value: T): void;
    remove<T>(key: any): void;
    hasKey<T>(key: any): boolean;
  }
  export function makeStateKey<T = void>(key: string): any;
  export const CUSTOM_ELEMENTS_SCHEMA: any;
  export const NO_ERRORS_SCHEMA: any;
  export const LOCALE_ID: InjectionToken<string>;
  export const PLATFORM_ID: InjectionToken<object>;
  export const DOCUMENT: any;
}

declare module '@angular/common' {
  export class CommonModule {}
  export class AsyncPipe {
    transform<T = any>(obj: any): T | null;
  }
  export class DatePipe {
    transform(value: any, format?: string, timezone?: string, locale?: string): string | null;
  }
  export class CurrencyPipe {
    transform(value: any, ...args: any[]): string | null;
  }
  export class DecimalPipe {
    transform(value: any, ...args: any[]): string | null;
  }
  export class PercentPipe {
    transform(value: any, ...args: any[]): string | null;
  }
  export class JsonPipe {
    transform(value: any): string;
  }
  export class KeyValuePipe {
    transform(input: any, compareFn?: any): any;
  }
  export class LowerCasePipe {
    transform(value: any): any;
  }
  export class UpperCasePipe {
    transform(value: any): any;
  }
  export class TitleCasePipe {
    transform(value: any): any;
  }
  export class SlicePipe {
    transform(value: any, start: number, end?: number): any;
  }
  export class NgIf {}
  export class NgFor {}
  export class NgForOf {}
  export class NgSwitch {}
  export class NgSwitchCase {}
  export class NgSwitchDefault {}
  export class NgClass {}
  export class NgStyle {}
  export class NgTemplateOutlet {}
  export class NgComponentOutlet {}
  export class NgOptimizedImage {}
  export class Location {
    back(): void;
    forward(): void;
    path(includeHash?: boolean): string;
  }
  export const DOCUMENT: any;
  export function isPlatformBrowser(platformId: object): boolean;
  export function isPlatformServer(platformId: object): boolean;
  export function registerLocaleData(data: any, localeId?: any, extraData?: any): void;
  export function formatDate(value: any, format: string, locale: string, timezone?: string): string;
  export function formatCurrency(value: number, locale: string, currency: string, ...args: any[]): string;
  export function formatNumber(value: number, locale: string, digitsInfo?: string): string;
}

declare module '@angular/common/http' {
  export class HttpClient {
    get<T = any>(url: string, options?: any): any;
    post<T = any>(url: string, body: any, options?: any): any;
    put<T = any>(url: string, body: any, options?: any): any;
    patch<T = any>(url: string, body: any, options?: any): any;
    delete<T = any>(url: string, options?: any): any;
    head<T = any>(url: string, options?: any): any;
    options<T = any>(url: string, options?: any): any;
    request<T = any>(first: any, url?: string, options?: any): any;
  }
  export class HttpHeaders {
    constructor(headers?: string | Record<string, string | number | Array<string | number>>);
    set(name: string, value: string | string[]): HttpHeaders;
    append(name: string, value: string | string[]): HttpHeaders;
    delete(name: string, value?: string | string[]): HttpHeaders;
    get(name: string): string | null;
    has(name: string): boolean;
  }
  export class HttpParams {
    constructor(options?: any);
    set(param: string, value: string | number | boolean): HttpParams;
    append(param: string, value: string | number | boolean): HttpParams;
    delete(param: string, value?: string | number | boolean): HttpParams;
    get(param: string): string | null;
    has(param: string): boolean;
    toString(): string;
  }
  export class HttpResponse<T = any> {
    body: T | null;
    status: number;
    statusText: string;
    headers: HttpHeaders;
    url: string | null;
    ok: boolean;
  }
  export class HttpErrorResponse {
    error: any;
    status: number;
    statusText: string;
    headers: HttpHeaders;
    url: string | null;
    message: string;
    name: string;
    ok: boolean;
    constructor(init?: any);
  }
  export class HttpRequest<T = any> {
    url: string;
    method: string;
    body: T | null;
    headers: HttpHeaders;
    params: HttpParams;
    clone(update?: any): HttpRequest<T>;
  }
  export type HttpEvent<T = any> = any;
  export enum HttpEventType {
    Sent = 0,
    UploadProgress = 1,
    ResponseHeader = 2,
    DownloadProgress = 3,
    Response = 4,
    User = 5,
  }
  export class HttpHandler {
    handle(req: HttpRequest<any>): any;
  }
  export type HttpHandlerFn = (req: HttpRequest<unknown>) => any;
  export interface HttpInterceptor {
    intercept(req: HttpRequest<any>, next: HttpHandler): any;
  }
  export type HttpInterceptorFn = (req: HttpRequest<unknown>, next: HttpHandlerFn) => any;
  export class HttpContext {
    set<T>(token: HttpContextToken<T>, value: T): HttpContext;
    get<T>(token: HttpContextToken<T>): T;
  }
  export class HttpContextToken<T> {
    constructor(defaultValue: () => T);
  }
  export class HttpClientModule {}
  export const HTTP_INTERCEPTORS: any;
  export interface HttpResourceRef<T> {
    value: () => T;
    status: () => any;
    error: () => unknown;
    isLoading: () => boolean;
    hasValue(): boolean;
    reload(): boolean;
    destroy(): void;
    [key: string]: any;
  }
  export interface HttpResourceFn {
    <T = unknown>(url: any, options?: any): HttpResourceRef<T | undefined>;
    text(url: any, options?: any): HttpResourceRef<string | undefined>;
    blob(url: any, options?: any): HttpResourceRef<Blob | undefined>;
    arrayBuffer(url: any, options?: any): HttpResourceRef<ArrayBuffer | undefined>;
  }
  export const httpResource: HttpResourceFn;
  export function provideHttpClient(...features: any[]): any;
  export function withInterceptors(interceptorFns: HttpInterceptorFn[]): any;
  export function withInterceptorsFromDi(): any;
  export function withFetch(): any;
  export function withJsonpSupport(): any;
  export function withXsrfConfiguration(options?: any): any;
  export function withNoXsrfProtection(): any;
  export function withRequestsMadeViaParent(): any;
}

declare module '@angular/router' {
  export interface ParamMap {
    has(name: string): boolean;
    get(name: string): string | null;
    getAll(name: string): string[];
    readonly keys: string[];
  }
  export type Params = Record<string, any>;
  export interface NavigationExtras {
    [key: string]: any;
  }
  export class ActivatedRouteSnapshot {
    params: Params;
    queryParams: Params;
    paramMap: ParamMap;
    queryParamMap: ParamMap;
    data: Record<string, any>;
    url: any[];
  }
  export class RouterStateSnapshot {
    url: string;
    root: ActivatedRouteSnapshot;
  }
  export class ActivatedRoute {
    snapshot: ActivatedRouteSnapshot;
    params: any;
    queryParams: any;
    paramMap: any;
    queryParamMap: any;
    data: any;
    url: any;
    fragment: any;
    parent: ActivatedRoute | null;
  }
  export class UrlTree {}
  export class Router {
    url: string;
    events: any;
    navigate(commands: any[], extras?: NavigationExtras): Promise<boolean>;
    navigateByUrl(url: string | UrlTree, extras?: NavigationExtras): Promise<boolean>;
    createUrlTree(commands: any[], extras?: NavigationExtras): UrlTree;
  }
  export class RouterLink {}
  export class RouterLinkActive {}
  export class RouterOutlet {}
  export class RouterModule {
    static forRoot(routes: Routes, config?: any): any;
    static forChild(routes: Routes): any;
  }
  export class NavigationStart { id: number; url: string; }
  export class NavigationEnd { id: number; url: string; urlAfterRedirects: string; }
  export class NavigationCancel { id: number; url: string; }
  export class NavigationError { id: number; url: string; error: any; }
  export type Route = Record<string, any>;
  export type Routes = Route[];
  export type CanActivateFn = (route: ActivatedRouteSnapshot, state: RouterStateSnapshot) => any;
  export type CanActivateChildFn = (childRoute: ActivatedRouteSnapshot, state: RouterStateSnapshot) => any;
  export type CanDeactivateFn<T = any> = (component: T, currentRoute: ActivatedRouteSnapshot, currentState: RouterStateSnapshot, nextState: RouterStateSnapshot) => any;
  export type CanMatchFn = (route: Route, segments: any[]) => any;
  export type ResolveFn<T = any> = (route: ActivatedRouteSnapshot, state: RouterStateSnapshot) => any;
  export class PreloadAllModules {}
  export class NoPreloading {}
  export class TitleStrategy {
    updateTitle(snapshot: RouterStateSnapshot): void;
  }
  export function provideRouter(routes: Routes, ...features: any[]): any;
  export function withComponentInputBinding(): any;
  export function withInMemoryScrolling(options?: any): any;
  export function withRouterConfig(options?: any): any;
  export function withPreloading(preloadingStrategy: any): any;
  export function withDebugTracing(): any;
  export function withHashLocation(): any;
  export function withViewTransitions(options?: any): any;
  export function withNavigationErrorHandler(fn: any): any;
}

declare module '@angular/forms' {
  export class FormsModule {}
  export class ReactiveFormsModule {}
  export type ValidationErrors = Record<string, any>;
  export type ValidatorFn = (control: AbstractControl) => ValidationErrors | null;
  export type AsyncValidatorFn = (control: AbstractControl) => any;
  export class AbstractControl<TValue = any, TRawValue extends TValue = TValue> {
    value: TValue;
    valid: boolean;
    invalid: boolean;
    dirty: boolean;
    pristine: boolean;
    touched: boolean;
    untouched: boolean;
    pending: boolean;
    disabled: boolean;
    enabled: boolean;
    status: string;
    errors: ValidationErrors | null;
    parent: FormGroup | FormArray | null;
    root: AbstractControl;
    valueChanges: any;
    statusChanges: any;
    setValue(value: TRawValue, options?: any): void;
    patchValue(value: any, options?: any): void;
    reset(value?: any, options?: any): void;
    markAsTouched(opts?: any): void;
    markAllAsTouched(): void;
    markAsUntouched(opts?: any): void;
    markAsDirty(opts?: any): void;
    markAsPristine(opts?: any): void;
    markAsPending(opts?: any): void;
    disable(opts?: any): void;
    enable(opts?: any): void;
    setValidators(validators: ValidatorFn | ValidatorFn[] | null): void;
    setAsyncValidators(validators: AsyncValidatorFn | AsyncValidatorFn[] | null): void;
    addValidators(validators: ValidatorFn | ValidatorFn[]): void;
    removeValidators(validators: ValidatorFn | ValidatorFn[]): void;
    clearValidators(): void;
    clearAsyncValidators(): void;
    setErrors(errors: ValidationErrors | null, opts?: any): void;
    getError(errorCode: string, path?: any): any;
    hasError(errorCode: string, path?: any): boolean;
    updateValueAndValidity(opts?: any): void;
    get(path: any): AbstractControl | null;
    getRawValue(): TRawValue;
  }
  export class FormControl<TValue = any> extends AbstractControl<TValue> {
    constructor(formState?: any, validatorOrOpts?: any, asyncValidator?: any);
  }
  export class FormGroup<TControl extends Record<string, AbstractControl> = any> extends AbstractControl<any> {
    controls: TControl;
    constructor(controls: TControl, validatorOrOpts?: any, asyncValidator?: any);
    addControl(name: string, control: AbstractControl, options?: any): void;
    removeControl(name: string, options?: any): void;
    setControl(name: string, control: AbstractControl, options?: any): void;
    contains(controlName: string): boolean;
    getRawValue(): any;
  }
  export class FormArray<TControl extends AbstractControl = any> extends AbstractControl<any> {
    controls: TControl[];
    length: number;
    constructor(controls: TControl[], validatorOrOpts?: any, asyncValidator?: any);
    at(index: number): TControl;
    push(control: TControl, options?: any): void;
    insert(index: number, control: TControl, options?: any): void;
    removeAt(index: number, options?: any): void;
    clear(options?: any): void;
  }
  export class FormBuilder {
    group(controls: Record<string, any>, options?: any): FormGroup;
    control(formState: any, validatorOrOpts?: any, asyncValidator?: any): FormControl;
    array(controls: any[], validatorOrOpts?: any, asyncValidator?: any): FormArray;
    nonNullable: NonNullableFormBuilder;
  }
  export class NonNullableFormBuilder extends FormBuilder {}
  export class Validators {
    static required: ValidatorFn;
    static requiredTrue: ValidatorFn;
    static email: ValidatorFn;
    static nullValidator: ValidatorFn;
    static min(min: number): ValidatorFn;
    static max(max: number): ValidatorFn;
    static minLength(minLength: number): ValidatorFn;
    static maxLength(maxLength: number): ValidatorFn;
    static pattern(pattern: string | RegExp): ValidatorFn;
    static compose(validators: Array<ValidatorFn | null | undefined> | null): ValidatorFn | null;
    static composeAsync(validators: Array<AsyncValidatorFn | null | undefined> | null): AsyncValidatorFn | null;
  }
  export interface ControlValueAccessor {
    writeValue(obj: any): void;
    registerOnChange(fn: any): void;
    registerOnTouched(fn: any): void;
    setDisabledState?(isDisabled: boolean): void;
  }
  export const NG_VALUE_ACCESSOR: any;
}

declare module '@angular/core/rxjs-interop' {
  export function takeUntilDestroyed<T = any>(destroyRef?: any): any;
  export function toSignal<T = any>(source: any, options?: any): () => T;
  export function toObservable<T = any>(source: () => T, options?: any): any;
  export function outputFromObservable<T = any>(observable: any, opts?: any): any;
  export function outputToObservable<T = any>(ref: any): any;
  export function rxResource<T = any, R = any>(options: any): any;
}

declare module '@angular/platform-browser' {
  export type SafeHtml = any;
  export type SafeUrl = any;
  export type SafeResourceUrl = any;
  export type SafeStyle = any;
  export type SafeScript = any;
  export class DomSanitizer {
    sanitize(context: any, value: any): string | null;
    bypassSecurityTrustHtml(value: string): SafeHtml;
    bypassSecurityTrustStyle(value: string): SafeStyle;
    bypassSecurityTrustScript(value: string): SafeScript;
    bypassSecurityTrustUrl(value: string): SafeUrl;
    bypassSecurityTrustResourceUrl(value: string): SafeResourceUrl;
  }
  export class Title {
    setTitle(newTitle: string): void;
    getTitle(): string;
  }
  export class Meta {
    updateTag(tag: any, selector?: string): any;
  }
  export class BrowserModule {}
  export function bootstrapApplication(rootComponent: any, options?: any): Promise<any>;
}
`;

const VIRTUAL_RXJS_SHIM_CONTENT = `
declare module 'rxjs' {
  export class Subscription {
    closed: boolean;
    unsubscribe(): void;
    add(teardown: any): void;
  }
  export class Subscriber<T = any> extends Subscription {
    next(value?: T): void;
    error(err?: any): void;
    complete(): void;
  }
  export type UnaryFunction<T, R> = (source: T) => R;
  export type OperatorFunction<T = any, R = any> = UnaryFunction<Observable<T>, Observable<R>>;
  export type MonoTypeOperatorFunction<T = any> = OperatorFunction<T, T>;
  export type ObservableInput<T = any> = any;
  export type SchedulerLike = any;
  export class Observable<T = any> {
    constructor(subscribe?: (subscriber: Subscriber<T>) => any);
    pipe(...operations: any[]): Observable<any>;
    subscribe(observerOrNext?: any, error?: any, complete?: any): Subscription;
  }
  export class Subject<T = any> extends Observable<T> {
    next(value?: T): void;
    error(err?: any): void;
    complete(): void;
    asObservable(): Observable<T>;
  }
  export class BehaviorSubject<T = any> extends Subject<T> {
    constructor(value: T);
    readonly value: T;
    getValue(): T;
  }
  export class ReplaySubject<T = any> extends Subject<T> {
    constructor(bufferSize?: number, windowTime?: number, timestampProvider?: any);
  }
  export class AsyncSubject<T = any> extends Subject<T> {}
  export const EMPTY: Observable<never>;
  export const NEVER: Observable<never>;
  export function of<T = any>(...args: any[]): Observable<T>;
  export function from<T = any>(input: any, scheduler?: any): Observable<T>;
  export function fromEvent<T = any>(target: any, eventName: string, ...args: any[]): Observable<T>;
  export function interval(period?: number, scheduler?: any): Observable<number>;
  export function timer(dueTime: number | Date, intervalOrScheduler?: any, scheduler?: any): Observable<number>;
  export function defer<T = any>(observableFactory: () => any): Observable<T>;
  export function throwError(errorOrErrorFactory: any): Observable<never>;
  export function combineLatest(...args: any[]): Observable<any>;
  export function forkJoin(...args: any[]): Observable<any>;
  export function merge(...args: any[]): Observable<any>;
  export function concat(...args: any[]): Observable<any>;
  export function zip(...args: any[]): Observable<any>;
  export function race(...args: any[]): Observable<any>;
  export function iif(condition: () => boolean, trueResult: any, falseResult: any): Observable<any>;
  export function firstValueFrom<T = any>(source: Observable<T>, config?: any): Promise<T>;
  export function lastValueFrom<T = any>(source: Observable<T>, config?: any): Promise<T>;
  export function isObservable(obj: any): obj is Observable<unknown>;
  export function map<T = any, R = any>(project: (value: T, index: number) => R): any;
  export function switchMap<T = any, R = any>(project: (value: T, index: number) => any): any;
  export function mergeMap<T = any, R = any>(project: (value: T, index: number) => any, concurrent?: number): any;
  export function concatMap<T = any, R = any>(project: (value: T, index: number) => any): any;
  export function exhaustMap<T = any, R = any>(project: (value: T, index: number) => any): any;
  export function tap<T = any>(observerOrNext?: any, error?: any, complete?: any): any;
  export function filter<T = any>(predicate: (value: T, index: number) => boolean): any;
  export function catchError<T = any, O = any>(selector: (err: any, caught: Observable<T>) => O): any;
  export function retry<T = any>(config?: any): any;
  export function finalize<T = any>(callback: () => void): any;
  export function takeUntil<T = any>(notifier: any): any;
  export function take<T = any>(count: number): any;
  export function takeWhile<T = any>(predicate: (value: T, index: number) => boolean, inclusive?: boolean): any;
  export function first<T = any>(predicate?: any, defaultValue?: any): any;
  export function last<T = any>(predicate?: any, defaultValue?: any): any;
  export function skip<T = any>(count: number): any;
  export function debounceTime<T = any>(dueTime: number, scheduler?: any): any;
  export function throttleTime<T = any>(duration: number, scheduler?: any, config?: any): any;
  export function distinctUntilChanged<T = any>(comparator?: any, keySelector?: any): any;
  export function startWith<T = any>(...values: any[]): any;
  export function shareReplay<T = any>(configOrBufferSize?: any, windowTime?: number, scheduler?: any): any;
  export function share<T = any>(options?: any): any;
  export function scan<T = any, A = any>(accumulator: (acc: A, value: T, index: number) => A, seed?: A): any;
  export function reduce<T = any, A = any>(accumulator: (acc: A, value: T, index: number) => A, seed?: A): any;
  export function delay<T = any>(due: number | Date, scheduler?: any): any;
  export function timeout<T = any>(config: any, scheduler?: any): any;
  export function withLatestFrom(...inputs: any[]): any;
  export function defaultIfEmpty<T = any>(defaultValue: T): any;
  export function pluck(...properties: string[]): any;
  export function pairwise<T = any>(): any;
  export function bufferTime<T = any>(...args: any[]): any;
  export function auditTime<T = any>(duration: number, scheduler?: any): any;
}

declare module 'rxjs/operators' {
  export {
    map,
    switchMap,
    mergeMap,
    concatMap,
    exhaustMap,
    tap,
    filter,
    catchError,
    retry,
    finalize,
    takeUntil,
    take,
    takeWhile,
    first,
    last,
    skip,
    debounceTime,
    throttleTime,
    distinctUntilChanged,
    startWith,
    shareReplay,
    share,
    scan,
    reduce,
    delay,
    timeout,
    withLatestFrom,
    defaultIfEmpty,
    pluck,
    pairwise,
    bufferTime,
    auditTime,
  } from 'rxjs';
}
`;

interface ParsedDiagnostic {
  filePath: string;
  line: number;
  column?: number;
  code: string;
  message: string;
  /** PR file paths that TypeChecker or AST attribution identified as the root cause of this diagnostic */
  causedByPrFiles?: Set<string>;
  /** Exported symbol names directly referenced at the diagnostic expression */
  causedBySymbols?: Set<string>;
  /** True when Strategy B TypeChecker already resolved attribution for this diagnostic */
  attributedByTypeChecker?: boolean;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeRelativePath(resolvedRoot: string, rawFilePath: string): string {
  const cleaned = rawFilePath.trim();
  const rel = path.isAbsolute(cleaned) ? path.relative(resolvedRoot, cleaned) : cleaned;
  return rel.replace(/\\/g, '/').replace(/^\.\//, '');
}

function diagnosticPriority(code: string): number {
  if (HIGH_PRIORITY_TS_CODES.has(code) || code.startsWith('NG')) {
    return 0;
  }
  if (MEDIUM_PRIORITY_TS_CODES.has(code)) {
    return 1;
  }
  return 2;
}

function isSolutionStyleTsConfig(fullPath: string): { isSolution: boolean; refPaths: string[] } {
  try {
    const read = ts.readConfigFile(fullPath, ts.sys.readFile);
    if (read.error || !read.config || typeof read.config !== 'object') {
      return { isSolution: false, refPaths: [] };
    }
    const cfg = read.config as {
      files?: unknown;
      references?: Array<{ path?: string }>;
    };
    const hasEmptyFiles = Array.isArray(cfg.files) && cfg.files.length === 0;
    const refs = Array.isArray(cfg.references)
      ? cfg.references
          .map((r) => (typeof r?.path === 'string' ? r.path.trim() : ''))
          .filter(Boolean)
      : [];
    return {
      isSolution: hasEmptyFiles && refs.length > 0,
      refPaths: refs,
    };
  } catch {
    return { isSolution: false, refPaths: [] };
  }
}

function findTsConfig(resolvedRoot: string): { fileName: string; fullPath: string } | null {
  const rootConfig = path.join(resolvedRoot, 'tsconfig.json');
  const appConfig = path.join(resolvedRoot, 'tsconfig.app.json');

  if (fs.existsSync(rootConfig)) {
    const { isSolution, refPaths } = isSolutionStyleTsConfig(rootConfig);
    if (isSolution) {
      // Standard Angular 17-19 solution tsconfig ("files": [], "references": [...]):
      // prefer tsconfig.app.json so tsc compiles real app files instead of 0 files.
      if (fs.existsSync(appConfig)) {
        return { fileName: 'tsconfig.app.json', fullPath: appConfig };
      }
      // Otherwise choose first non-spec referenced tsconfig file that exists
      const candidates: Array<{ fileName: string; fullPath: string }> = [];
      for (const ref of refPaths) {
        const cleaned = ref.replace(/\\/g, '/').replace(/^\.\//, '');
        const resolved = path.resolve(resolvedRoot, cleaned);
        const fileCandidate = resolved.endsWith('.json')
          ? resolved
          : path.join(resolved, 'tsconfig.json');
        if (fs.existsSync(fileCandidate)) {
          const relName = path.relative(resolvedRoot, fileCandidate).replace(/\\/g, '/');
          candidates.push({ fileName: relName, fullPath: fileCandidate });
        }
      }
      const nonSpec = candidates.find((c) => !/\.spec\.json$/i.test(c.fileName));
      if (nonSpec) return nonSpec;
      if (candidates.length > 0) return candidates[0];
    }
    return { fileName: 'tsconfig.json', fullPath: rootConfig };
  }

  if (fs.existsSync(appConfig)) {
    return { fileName: 'tsconfig.app.json', fullPath: appConfig };
  }

  return null;
}

/** Do not apply one package's aliases and compiler flags to another package. */
function reviewConfigs(root: string, units: AngularUnit[], headRef?: string) {
  const primary = findTsConfig(root);
  if (primary) return {configs: [primary], skipped: 0};
  let skipped = 0;
  let unmanagedJs = 0;
  let tree: Set<string> | undefined;
  const safe = isSafeGitRef(headRef);
  const configs = new Set<string>();
  const cache = new Map<string, ReturnType<typeof findTsConfig>>();
  for (const unit of units) for (const file of unit.files) {
    if (file.isBinary || !/\.[cm]?[jt]sx?$/i.test(file.path)) continue;
    let dir = path.dirname(path.resolve(root, file.path));
    let selected: string | undefined;
    while (dir !== root && dir.startsWith(root + path.sep)) {
      if (!cache.has(dir)) cache.set(dir, findTsConfig(dir));
      const config = cache.get(dir);
      if (config) {
        selected = config.fullPath;
        break;
      }
      dir = path.dirname(dir);
    }
    // A package present in a historical head may have been removed on disk.
    if (!selected && safe && file.status !== 'deleted') {
      tree ??= new Set(listGitTreeFilesSync(root, safe).files);
      let parent = path.posix.dirname(file.path);
      while (parent !== '.' && parent !== '/' && !parent.startsWith('..')) {
        const candidate = ['tsconfig.json','tsconfig.app.json'].find(name => tree!.has(parent + '/' + name));
        if (candidate) {
          selected = path.resolve(root, parent, candidate);
          break;
        }
        parent = path.posix.dirname(parent);
      }
    }
    if (!selected || !selected.startsWith(root + path.sep)) {
      if (file.status === 'deleted') continue;
      if (/\.[cm]?jsx?$/i.test(file.path)) {
        unmanagedJs++;
        continue;
      }
      skipped++;
      continue;
    }
    configs.add(selected);

  }
  return { configs: [...configs].map(fullPath => ({fullPath, fileName: path.relative(root, fullPath)})), skipped, unmanagedJs };
}

function reviewConfig(root: string, units: AngularUnit[]) {
  const {configs} = reviewConfigs(root, units);
  return configs.length === 1 ? configs[0] : undefined;
}

function findLocalCompilerBin(resolvedRoot: string): { bin: string; tool: 'ngc' | 'tsc' } | null {
  const ext = process.platform === 'win32' ? '.cmd' : '';
  const ngcBin = path.join(resolvedRoot, 'node_modules', '.bin', `ngc${ext}`);
  if (fs.existsSync(ngcBin)) {
    return { bin: ngcBin, tool: 'ngc' };
  }
  const tscBin = path.join(resolvedRoot, 'node_modules', '.bin', `tsc${ext}`);
  if (fs.existsSync(tscBin)) {
    return { bin: tscBin, tool: 'tsc' };
  }
  return null;
}

function parseCliDiagnostics(output: string, resolvedRoot: string): ParsedDiagnostic[] {
  const diagnostics: ParsedDiagnostic[] = [];
  const lines = output.split(/\r?\n/);
  let current: ParsedDiagnostic | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const m = DIAGNOSTIC_LINE_RE.exec(trimmed);
    if (m) {
      const filePath = normalizeRelativePath(resolvedRoot, m[1]);
      const line = Number.parseInt(m[2], 10);
      const column = Number.parseInt(m[3], 10);
      const code = m[4];
      const message = m[5].trim();
      if (!filePath || !Number.isFinite(line) || line < 1) {
        current = null;
        continue;
      }
      current = {
        filePath,
        line,
        ...(Number.isFinite(column) && column >= 1 ? { column } : {}),
        code,
        message,
      };
      diagnostics.push(current);
      continue;
    }

    // Join indented continuation lines (e.g. chained TS2322 / TS2345 / TS2769 messages) with a single space
    // so CLI diagnostic text matches `ts.flattenDiagnosticMessageText(d.messageText, ' ')` verbatim!
    if (current && /^[ \t]+\S/.test(rawLine)) {
      current.message = `${current.message} ${trimmed}`;
    } else {
      current = null;
    }
  }

  return diagnostics;
}

function findDeepestNodeAtPosition(sf: ts.SourceFile, pos: number): ts.Node | undefined {
  let found: ts.Node | undefined;
  const visit = (node: ts.Node): void => {
    const start = node.getStart(sf);
    const end = node.getEnd();
    if (pos >= start && pos <= end) {
      found = node;
      ts.forEachChild(node, visit);
    }
  };
  visit(sf);
  return found;
}

interface CompilerPathAlias {
  prefix: string;
  suffix: string;
  hasWildcard: boolean;
  targets: string[];
}

interface CompilerPathConfig {
  baseUrl: string;
  aliases: CompilerPathAlias[];
}

function buildPathConfigFromCompilerOptions(
  resolvedRoot: string,
  options: ts.CompilerOptions,
): CompilerPathConfig {
  const aliases: CompilerPathAlias[] = [];
  const rawPaths = options.paths ?? {};
  const baseUrlRaw = options.baseUrl
    ? normalizeRelativePath(resolvedRoot, options.baseUrl)
    : '.';
  const baseUrl = baseUrlRaw || '.';

  for (const [pattern, targets] of Object.entries(rawPaths)) {
    if (!Array.isArray(targets) || targets.length === 0) continue;
    const starIdx = pattern.indexOf('*');
    if (starIdx >= 0) {
      aliases.push({
        prefix: pattern.slice(0, starIdx),
        suffix: pattern.slice(starIdx + 1),
        hasWildcard: true,
        targets,
      });
    } else {
      aliases.push({
        prefix: pattern,
        suffix: '',
        hasWildcard: false,
        targets,
      });
    }
  }
  aliases.sort((a, b) => b.prefix.length - a.prefix.length);
  return { baseUrl, aliases };
}

function resolveModuleSpecifierCandidates(
  fromRelPath: string,
  specifier: string,
  pathConfig?: CompilerPathConfig,
): string[] {
  const candidateBases: string[] = [];

  if (specifier.startsWith('.')) {
    const cleaned = specifier.replace(/\.(?:js|mjs|cjs|ts|tsx)$/, '');
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRelPath), cleaned));
    candidateBases.push(base);
  } else if (pathConfig) {
    for (const alias of pathConfig.aliases) {
      if (alias.hasWildcard) {
        if (
          specifier.startsWith(alias.prefix) &&
          specifier.endsWith(alias.suffix) &&
          specifier.length >= alias.prefix.length + alias.suffix.length
        ) {
          const captured = specifier.slice(
            alias.prefix.length,
            specifier.length - alias.suffix.length,
          );
          for (const targetPattern of alias.targets) {
            const replaced = targetPattern.replace('*', captured).replace(/\.(?:js|mjs|cjs|ts|tsx)$/, '');
            const joined =
              pathConfig.baseUrl && pathConfig.baseUrl !== '.'
                ? path.posix.normalize(path.posix.join(pathConfig.baseUrl, replaced))
                : path.posix.normalize(replaced);
            candidateBases.push(joined);
          }
          break;
        }
      } else if (specifier === alias.prefix) {
        for (const targetPattern of alias.targets) {
          const cleaned = targetPattern.replace(/\.(?:js|mjs|cjs|ts|tsx)$/, '');
          const joined =
            pathConfig.baseUrl && pathConfig.baseUrl !== '.'
              ? path.posix.normalize(path.posix.join(pathConfig.baseUrl, cleaned))
              : path.posix.normalize(cleaned);
          candidateBases.push(joined);
        }
        break;
      }
    }
  }

  const trials: string[] = [];
  for (const base of candidateBases) {
    for (const trial of [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`, base]) {
      const norm = trial.replace(/\\/g, '/').replace(/^\.\//, '');
      if (norm && !trials.includes(norm)) trials.push(norm);
    }
  }
  return trials;
}

function resolveModuleSpecifierToPrFile(
  fromRelPath: string,
  specifier: string,
  prFilePaths: Set<string>,
  pathConfig?: CompilerPathConfig,
): string | null {
  const trials = resolveModuleSpecifierCandidates(fromRelPath, specifier, pathConfig);
  for (const norm of trials) {
    if (prFilePaths.has(norm)) return norm;
  }
  return null;
}

function extractMissingMemberNameFromDiagnostic(message: string): string | undefined {
  const m = message.match(/has no exported member (?:named )?['"`]([A-Za-z_$][\w$]*)['"`]/i);
  return m?.[1];
}

/**
 * Follows untouched barrel files (`index.ts` with `export * from '...'` or `export { foo } from '...'`)
 * so TS2305/TS2724 errors on external callers importing via a barrel accurately attribute to the
 * underlying modified PR file that removed/renamed the export!
 */
function traceBarrelReExportsToPrFiles(
  barrelRelPath: string,
  missingMember: string | undefined,
  prIndex: PrUnitSymbolIndex,
  readSourceFile: (relPath: string) => ts.SourceFile | undefined,
  pathConfig?: CompilerPathConfig,
  maxDepth = 4,
): { files: Set<string>; symbols: Set<string> } {
  const outFiles = new Set<string>();
  const outSymbols = new Set<string>();
  const wildcardPrCandidates = new Set<string>();
  const visited = new Set<string>();

  const walk = (relPath: string, depth: number): void => {
    if (depth > maxDepth || visited.has(relPath)) return;
    visited.add(relPath);

    const sf = readSourceFile(relPath);
    if (!sf) return;

    for (const stmt of sf.statements) {
      if (!ts.isExportDeclaration(stmt) || !stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) {
        continue;
      }
      const spec = stmt.moduleSpecifier.text;
      let explicitlyMatchesMissing = false;
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        if (missingMember) {
          explicitlyMatchesMissing = stmt.exportClause.elements.some(
            (el) => el.name.text === missingMember || el.propertyName?.text === missingMember,
          );
          if (!explicitlyMatchesMissing) continue;
        }
      }

      const prDirect = resolveModuleSpecifierToPrFile(relPath, spec, prIndex.prFilePaths, pathConfig);
      if (prDirect) {
        if (explicitlyMatchesMissing) {
          outFiles.add(prDirect);
          if (missingMember) outSymbols.add(missingMember);
        } else if (missingMember && prIndex.symbolToPrFiles.get(missingMember)?.has(prDirect)) {
          outFiles.add(prDirect);
          outSymbols.add(missingMember);
        } else {
          wildcardPrCandidates.add(prDirect);
        }
        continue;
      }

      // Recurse into nested barrel files
      const trials = resolveModuleSpecifierCandidates(relPath, spec, pathConfig);
      for (const trial of trials) {
        if (visited.has(trial)) continue;
        const nestedSf = readSourceFile(trial);
        if (nestedSf) {
          walk(trial, depth + 1);
          break;
        }
      }
    }
  };

  walk(barrelRelPath, 0);

  if (outFiles.size === 0 && wildcardPrCandidates.size > 0) {
    // If missingMember matched a PR symbol in one of the wildcard candidates, prefer those;
    // otherwise if there is a single wildcard PR re-export target, attribute to it.
    if (missingMember) {
      const bySym = prIndex.symbolToPrFiles.get(missingMember);
      if (bySym) {
        for (const cand of wildcardPrCandidates) {
          if (bySym.has(cand)) {
            outFiles.add(cand);
            outSymbols.add(missingMember);
          }
        }
      }
    }
    if (outFiles.size === 0 && wildcardPrCandidates.size === 1) {
      for (const cand of wildcardPrCandidates) outFiles.add(cand);
      if (missingMember) outSymbols.add(missingMember);
    }
  }

  return { files: outFiles, symbols: outSymbols };
}

function matchesConfiguredPathAlias(specifier: string, pathConfig?: CompilerPathConfig): boolean {
  if (!pathConfig) return false;
  for (const alias of pathConfig.aliases) {
    if (alias.hasWildcard) {
      if (
        specifier.startsWith(alias.prefix) &&
        specifier.endsWith(alias.suffix) &&
        specifier.length >= alias.prefix.length + alias.suffix.length
      ) {
        return true;
      }
    } else if (specifier === alias.prefix) {
      return true;
    }
  }
  return false;
}

function collectAncestorCalls(node: ts.Node): Array<ts.CallExpression | ts.NewExpression> {
  const calls: Array<ts.CallExpression | ts.NewExpression> = [];
  let cur: ts.Node | undefined = node;
  while (cur && !ts.isSourceFile(cur)) {
    if (ts.isCallExpression(cur) || ts.isNewExpression(cur)) {
      calls.push(cur);
    }
    cur = cur.parent;
  }
  return calls;
}

/**
 * For TS2554 / TS2555 ("Expected N arguments, but got M"), TypeScript anchors `d.start` on the first
 * excess argument when M > N — which may itself be a nested CallExpression (e.g. `dispatch.submit('ORD-1', tags.buildTag())`).
 * Climbing to the enclosing CallExpression whose argument count matches M (and whose argument at index maxExpected
 * contains `targetPos`) prevents blaming the innocent nested helper (`TagService`) and finds the true broken callee (`DispatchService`).
 */
function findCallExpressionForArgCountDiagnostic(
  sf: ts.SourceFile,
  node: ts.Node,
  targetPos: number,
  message: string,
): ts.CallExpression | ts.NewExpression | undefined {
  const ancCalls = collectAncestorCalls(node);
  if (ancCalls.length === 0) return undefined;

  const argMatch = message.match(
    /Expected (?:at least )?(\d+)(?:-(\d+))? arguments?, but got (\d+)/i,
  );
  if (argMatch) {
    const maxExpected = Number.parseInt(argMatch[2] ?? argMatch[1], 10);
    const gotCount = Number.parseInt(argMatch[3], 10);

    if (gotCount > maxExpected) {
      // Excess argument: find the call whose arg count === gotCount and whose excess arg covers targetPos
      for (const call of ancCalls) {
        const args = call.arguments;
        if (!args || args.length !== gotCount) continue;
        const excessArg = args[maxExpected];
        if (excessArg) {
          const argStart = excessArg.getStart(sf);
          const argEnd = excessArg.getEnd();
          if (targetPos >= argStart && targetPos <= argEnd) {
            return call;
          }
        }
      }
    }

    // Too few arguments (or fallback): pick the innermost call whose actual arg count matches gotCount
    for (const call of ancCalls) {
      const actualCount = call.arguments?.length ?? 0;
      if (actualCount === gotCount) {
        return call;
      }
    }
  }

  return ancCalls[0];
}

/**
 * For TS2345 ("Argument of type X is not assignable to parameter of type Y"), find the innermost
 * CallExpression/NewExpression whose `arguments` list actually contains `targetPos` (skipping a nested
 * call expression whose callee is at `targetPos` because that call IS the argument to the outer call!).
 */
function findEnclosingCallContainingArgument(
  sf: ts.SourceFile,
  node: ts.Node,
  targetPos: number,
): ts.CallExpression | ts.NewExpression | undefined {
  const ancCalls = collectAncestorCalls(node);
  for (const call of ancCalls) {
    const args = call.arguments;
    if (!args || args.length === 0) continue;
    for (const arg of args) {
      if (targetPos >= arg.getStart(sf) && targetPos <= arg.getEnd()) {
        return call;
      }
    }
  }
  return ancCalls[0];
}

function collectSymbolPrAttribution(
  sym: ts.Symbol | undefined,
  checker: ts.TypeChecker,
  resolvedRoot: string,
  prFilePaths: Set<string>,
  outFiles: Set<string>,
  outSymbols: Set<string>,
): void {
  if (!sym) return;
  let target = sym;
  if (target.flags & ts.SymbolFlags.Alias) {
    try {
      const aliased = checker.getAliasedSymbol(target);
      if (aliased) target = aliased;
    } catch {
      // keep original symbol
    }
  }

  const decls = target.getDeclarations() ?? [];
  for (const decl of decls) {
    const sf = decl.getSourceFile();
    if (!sf) continue;
    const rel = normalizeRelativePath(resolvedRoot, sf.fileName);
    if (prFilePaths.has(rel)) {
      outFiles.add(rel);
      if (target.name) outSymbols.add(target.name);
      // Also add enclosing class/interface/enum name if member declaration
      const parent = decl.parent;
      if (
        parent &&
        (ts.isClassDeclaration(parent) ||
          ts.isInterfaceDeclaration(parent) ||
          ts.isEnumDeclaration(parent)) &&
        parent.name
      ) {
        outSymbols.add(parent.name.text);
      }
    }
  }
}

function collectTypePrAttribution(
  type: ts.Type | undefined,
  checker: ts.TypeChecker,
  resolvedRoot: string,
  prFilePaths: Set<string>,
  outFiles: Set<string>,
  outSymbols: Set<string>,
  depth = 0,
): void {
  if (!type || depth > 2) return;
  collectSymbolPrAttribution(
    type.getSymbol(),
    checker,
    resolvedRoot,
    prFilePaths,
    outFiles,
    outSymbols,
  );
  if (type.aliasSymbol) {
    collectSymbolPrAttribution(
      type.aliasSymbol,
      checker,
      resolvedRoot,
      prFilePaths,
      outFiles,
      outSymbols,
    );
  }
  if (type.isUnionOrIntersection()) {
    for (const member of type.types) {
      collectTypePrAttribution(
        member,
        checker,
        resolvedRoot,
        prFilePaths,
        outFiles,
        outSymbols,
        depth + 1,
      );
    }
  }
}

function attributeDiagnosticWithTypeChecker(
  d: ts.Diagnostic,
  program: ts.Program,
  checker: ts.TypeChecker,
  resolvedRoot: string,
  prIndex: PrUnitSymbolIndex,
  message: string,
  pathConfig?: CompilerPathConfig,
): { files: Set<string>; symbols: Set<string> } {
  const prFilePaths = prIndex.prFilePaths;
  const outFiles = new Set<string>();
  const outSymbols = new Set<string>();
  if (!d.file || d.start === undefined || prFilePaths.size === 0) {
    return { files: outFiles, symbols: outSymbols };
  }

  const sf = d.file;
  const diagRelPath = normalizeRelativePath(resolvedRoot, sf.fileName);
  const node = findDeepestNodeAtPosition(sf, d.start);
  if (!node) return { files: outFiles, symbols: outSymbols };

  let enclosingCall: ts.CallExpression | ts.NewExpression | undefined;
  let enclosingPropAccess: ts.PropertyAccessExpression | undefined;
  let enclosingImport: ts.ImportDeclaration | ts.ExportDeclaration | undefined;
  let enclosingTypeRef: ts.TypeReferenceNode | undefined;
  let enclosingVarOrAssign: ts.VariableDeclaration | ts.BinaryExpression | undefined;

  let cur: ts.Node | undefined = node;
  while (cur && !ts.isSourceFile(cur)) {
    if (!enclosingCall && (ts.isCallExpression(cur) || ts.isNewExpression(cur))) {
      enclosingCall = cur;
    }
    if (!enclosingPropAccess && ts.isPropertyAccessExpression(cur)) {
      enclosingPropAccess = cur;
    }
    if (!enclosingImport && (ts.isImportDeclaration(cur) || ts.isExportDeclaration(cur))) {
      enclosingImport = cur;
    }
    if (!enclosingTypeRef && ts.isTypeReferenceNode(cur)) {
      enclosingTypeRef = cur;
    }
    if (!enclosingVarOrAssign && (ts.isVariableDeclaration(cur) || ts.isBinaryExpression(cur))) {
      enclosingVarOrAssign = cur;
    }
    cur = cur.parent;
  }

  const code = `TS${d.code}`;

  const inspectCallCallee = (call: ts.CallExpression | ts.NewExpression): void => {
    const callee = call.expression;
    collectSymbolPrAttribution(
      checker.getSymbolAtLocation(callee),
      checker,
      resolvedRoot,
      prFilePaths,
      outFiles,
      outSymbols,
    );
    collectTypePrAttribution(
      checker.getTypeAtLocation(callee),
      checker,
      resolvedRoot,
      prFilePaths,
      outFiles,
      outSymbols,
    );
    if (ts.isPropertyAccessExpression(callee)) {
      collectSymbolPrAttribution(
        checker.getSymbolAtLocation(callee.name),
        checker,
        resolvedRoot,
        prFilePaths,
        outFiles,
        outSymbols,
      );
      collectTypePrAttribution(
        checker.getTypeAtLocation(callee.expression),
        checker,
        resolvedRoot,
        prFilePaths,
        outFiles,
        outSymbols,
      );
    }
  };

  // 1. Call-signature / arg-count mismatch (TS2554, TS2555, TS2769):
  // Climb to the enclosing CallExpression whose argument count matches the diagnostic message
  // (critical when `d.start` points to an excess argument that is itself a nested call!)
  // and attribute STRICTLY to that call's callee/receiver (NEVER to arguments).
  if (CALL_SIGNATURE_TS_CODES.has(code)) {
    const targetCall =
      code === 'TS2554' || code === 'TS2555'
        ? findCallExpressionForArgCountDiagnostic(sf, node, d.start, message)
        : enclosingCall;
    if (targetCall) {
      inspectCallCallee(targetCall);
      if (outFiles.size > 0) {
        return { files: outFiles, symbols: outSymbols };
      }
      // If the broken call's callee is NOT a PR file, do NOT fall through and blame an innocent argument!
      return { files: outFiles, symbols: outSymbols };
    }
  }

  // 2. Missing exported member or missing deleted/renamed module (TS2305, TS2307, TS2614, TS2724):
  if (IMPORT_MEMBER_TS_CODES.has(code)) {
    const missingMember = extractMissingMemberNameFromDiagnostic(message);
    if (enclosingImport?.moduleSpecifier) {
      const modSym = checker.getSymbolAtLocation(enclosingImport.moduleSpecifier);
      collectSymbolPrAttribution(
        modSym,
        checker,
        resolvedRoot,
        prFilePaths,
        outFiles,
        outSymbols,
      );
      if (ts.isStringLiteral(enclosingImport.moduleSpecifier)) {
        const resolved = resolveModuleSpecifierToPrFile(
          diagRelPath,
          enclosingImport.moduleSpecifier.text,
          prFilePaths,
          pathConfig,
        );
        if (resolved) outFiles.add(resolved);
      }

      // Barrel re-export traversal (`index.ts` re-exporting from a modified PR file):
      if (outFiles.size === 0) {
        const readProgramSf = (relPath: string): ts.SourceFile | undefined => {
          const abs = path.resolve(resolvedRoot, relPath);
          return program.getSourceFile(abs);
        };
        let barrelRelPath: string | undefined;
        const modDeclSf = modSym?.valueDeclaration?.getSourceFile() ?? modSym?.getDeclarations()?.[0]?.getSourceFile();
        if (modDeclSf) {
          const rel = normalizeRelativePath(resolvedRoot, modDeclSf.fileName);
          if (rel && !rel.startsWith('../') && !rel.startsWith('node_modules/')) {
            barrelRelPath = rel;
          }
        }
        if (!barrelRelPath && ts.isStringLiteral(enclosingImport.moduleSpecifier)) {
          const trials = resolveModuleSpecifierCandidates(
            diagRelPath,
            enclosingImport.moduleSpecifier.text,
            pathConfig,
          );
          barrelRelPath = trials.find((t) => Boolean(readProgramSf(t)));
        }
        if (barrelRelPath) {
          const traced = traceBarrelReExportsToPrFiles(
            barrelRelPath,
            missingMember,
            prIndex,
            readProgramSf,
            pathConfig,
          );
          for (const f of traced.files) outFiles.add(f);
          for (const s of traced.symbols) outSymbols.add(s);
        }
      }
    }
    if (code === 'TS2307' && outFiles.size === 0) {
      const modMatch = message.match(/Cannot find module ['"]([^'"]+)['"]/);
      if (modMatch?.[1]) {
        const resolved = resolveModuleSpecifierToPrFile(
          diagRelPath,
          modMatch[1],
          prFilePaths,
          pathConfig,
        );
        if (resolved) outFiles.add(resolved);
      }
    }
    if (outFiles.size > 0) {
      return { files: outFiles, symbols: outSymbols };
    }
  }

  // 3. Property does not exist on type (TS2339, TS2551):
  if (PROPERTY_MISSING_TS_CODES.has(code) && enclosingPropAccess) {
    collectTypePrAttribution(
      checker.getTypeAtLocation(enclosingPropAccess.expression),
      checker,
      resolvedRoot,
      prFilePaths,
      outFiles,
      outSymbols,
    );
    collectSymbolPrAttribution(
      checker.getSymbolAtLocation(enclosingPropAccess.expression),
      checker,
      resolvedRoot,
      prFilePaths,
      outFiles,
      outSymbols,
    );
    if (outFiles.size > 0) {
      return { files: outFiles, symbols: outSymbols };
    }
  }

  // 4. Argument type mismatch (TS2345): attribute ONLY to the callee/receiver of the call receiving
  // the mismatched parameter (e.g. OrderService.submit), NEVER bleeding to an innocent constant argument
  // (e.g. order.constants.ts) when the callee itself is a PR file!
  if (code === 'TS2345') {
    const argOwnerCall = findEnclosingCallContainingArgument(sf, node, d.start);
    if (argOwnerCall) {
      inspectCallCallee(argOwnerCall);
      if (outFiles.size > 0) {
        return { files: outFiles, symbols: outSymbols };
      }
    }
    // Only if the callee is NOT a PR file (e.g. external function receiving a PR constant whose type changed),
    // fall back to inspecting the argument expression itself.
    collectSymbolPrAttribution(
      checker.getSymbolAtLocation(node),
      checker,
      resolvedRoot,
      prFilePaths,
      outFiles,
      outSymbols,
    );
    collectTypePrAttribution(
      checker.getTypeAtLocation(node),
      checker,
      resolvedRoot,
      prFilePaths,
      outFiles,
      outSymbols,
    );
    return { files: outFiles, symbols: outSymbols };
  }

  // 5. Other type assignability errors (TS2322, TS2741, TS2353):
  if (TYPE_ASSIGN_TS_CODES.has(code)) {
    if (enclosingVarOrAssign) {
      const lhs = ts.isVariableDeclaration(enclosingVarOrAssign)
        ? enclosingVarOrAssign.type ?? enclosingVarOrAssign.name
        : enclosingVarOrAssign.left;
      collectTypePrAttribution(
        checker.getTypeAtLocation(lhs),
        checker,
        resolvedRoot,
        prFilePaths,
        outFiles,
        outSymbols,
      );
    }
    if (outFiles.size === 0 && enclosingCall) {
      inspectCallCallee(enclosingCall);
    }
    if (outFiles.size === 0) {
      collectSymbolPrAttribution(
        checker.getSymbolAtLocation(node),
        checker,
        resolvedRoot,
        prFilePaths,
        outFiles,
        outSymbols,
      );
      collectTypePrAttribution(
        checker.getTypeAtLocation(node),
        checker,
        resolvedRoot,
        prFilePaths,
        outFiles,
        outSymbols,
      );
    }
    if (outFiles.size > 0) {
      return { files: outFiles, symbols: outSymbols };
    }
  }

  // 6. General fallback across immediate AST context
  collectSymbolPrAttribution(
    checker.getSymbolAtLocation(node),
    checker,
    resolvedRoot,
    prFilePaths,
    outFiles,
    outSymbols,
  );
  collectTypePrAttribution(
    checker.getTypeAtLocation(node),
    checker,
    resolvedRoot,
    prFilePaths,
    outFiles,
    outSymbols,
  );
  if (enclosingTypeRef) {
    collectSymbolPrAttribution(
      checker.getSymbolAtLocation(enclosingTypeRef.typeName),
      checker,
      resolvedRoot,
      prFilePaths,
      outFiles,
      outSymbols,
    );
  }
  if (enclosingPropAccess) {
    collectTypePrAttribution(
      checker.getTypeAtLocation(enclosingPropAccess.expression),
      checker,
      resolvedRoot,
      prFilePaths,
      outFiles,
      outSymbols,
    );
  }
  if (enclosingCall) {
    inspectCallCallee(enclosingCall);
  }
  if (enclosingImport?.moduleSpecifier && ts.isStringLiteral(enclosingImport.moduleSpecifier)) {
    const resolved = resolveModuleSpecifierToPrFile(
      diagRelPath,
      enclosingImport.moduleSpecifier.text,
      prFilePaths,
      pathConfig,
    );
    if (resolved) outFiles.add(resolved);
  }

  return { files: outFiles, symbols: outSymbols };
}

async function runStrategyACli(
  resolvedRoot: string,
  bin: string,
  configFileName: string,
): Promise<{ ok: boolean; diagnostics: ParsedDiagnostic[]; error?: string }> {
  const args =
    configFileName === 'tsconfig.json'
      ? ['--noEmit', '--pretty', 'false']
      : ['-p', configFileName, '--noEmit', '--pretty', 'false'];

  try {
    const { stdout, stderr } = await execFile(bin, args, {
      cwd: resolvedRoot,
      timeout: COMPILER_TIMEOUT_MS,
      maxBuffer: COMPILER_MAX_BUFFER,
      env: process.env,
      windowsHide: true,
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin),
    });
    const combined = `${stdout ?? ''}\n${stderr ?? ''}`;
    return { ok: true, diagnostics: parseCliDiagnostics(combined, resolvedRoot) };
  } catch (err: unknown) {
    const e = err as {
      stdout?: string;
      stderr?: string;
      killed?: boolean;
      code?: string | number;
      signal?: string;
      message?: string;
    };
    if (e?.killed || e?.code === 'ETIMEDOUT' || e?.code === 'ENOENT') {
      return {
        ok: false,
        diagnostics: [],
        error: e?.message || `Compiler check timed out or binary unavailable (${String(e?.code ?? e?.signal)})`,
      };
    }
    const combined = `${typeof e?.stdout === 'string' ? e.stdout : ''}\n${typeof e?.stderr === 'string' ? e.stderr : ''}`;
    const diagnostics = parseCliDiagnostics(combined, resolvedRoot);
    // CRITICAL (DESK-C04): NEVER return `{ ok: true, diagnostics: [] }` when tsc/ngc exits non-zero
    // with zero file(l,c): error TS... diagnostics (e.g. TS18003, TS5023, OOM, crash)!
    if (diagnostics.length === 0) {
      const firstErrLine = combined
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 0);
      return {
        ok: false,
        diagnostics: [],
        error:
          firstErrLine ||
          e?.message ||
          `Compiler exited non-zero (${String(e?.code ?? e?.signal ?? 'error')}) without diagnostics`,
      };
    }
    return { ok: true, diagnostics };
  }
}

interface VirtualFsOverlay {
  /** Normalized absolute path -> virtual content */
  overrides: Map<string, string>;
  /** Normalized absolute path -> treated as deleted / non-existent */
  deleted: Set<string>;
  /** Extra root .ts files (e.g. PR added/renamed files when disk is on base) */
  extraRootFiles: string[];
  /** Optional git ref for fallback reads when disk is on a different branch */
  gitRef?: string;
}

function isSafeGitRef(ref?: string): string | undefined {
  if (!ref) return undefined;
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith('-') || trimmed.startsWith(':')) return undefined;
  if (/[\s\x00-\x1f\x7f]/.test(trimmed) || trimmed.includes('..')) return undefined;
  return trimmed;
}

function resolveGitCommitShaSync(resolvedRoot: string, ref: string): string | undefined {
  try {
    return execFileSync('git', ['rev-parse', '--verify', '--quiet', ref], {
      cwd: resolvedRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      windowsHide: true,
    }).trim() || undefined;
  } catch {
    return undefined;
  }
}

function gitShowFileCachedSync(
  resolvedRoot: string,
  ref: string,
  relPath: string,
  cache: Map<string, string | null>,
): string | null {
  const key = `${ref}:${relPath}`;
  if (cache.has(key)) return cache.get(key)!;
  try {
    const content = execFileSync('git', ['show', key], {
      cwd: resolvedRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 8 * 1024 * 1024,
      timeout: 3000,
      windowsHide: true,
    });
    cache.set(key, content);
    return content;
  } catch {
    cache.set(key, null);
    return null;
  }
}

/**
 * Reads many files of one commit through a single git process.
 * One `git show` per file is slow, and a timeout there used to fall back to whatever branch is on disk.
 */
function preloadGitFiles(
  resolvedRoot: string,
  ref: string,
  relPaths: string[],
  cache: Map<string, string | null>,
): void {
  const wanted = relPaths.filter((rel) => !cache.has(`${ref}:${rel}`) && !/[\r\n]/.test(rel));
  if (wanted.length === 0) return;
  let out: Buffer;
  try {
    out = execFileSync('git', ['cat-file', '--batch'], {
      cwd: resolvedRoot,
      input: wanted.map((rel) => `${ref}:${rel}`).join('\n') + '\n',
      stdio: ['pipe', 'pipe', 'ignore'],
      maxBuffer: 512 * 1024 * 1024,
      timeout: 60_000,
      windowsHide: true,
    });
  } catch {
    return;
  }
  let offset = 0;
  for (const rel of wanted) {
    const eol = out.indexOf(10, offset);
    if (eol < 0) return;
    const size = /^[0-9a-f]+ blob (\d+)$/.exec(out.toString('utf8', offset, eol));
    offset = eol + 1;
    if (!size) continue;
    const end = offset + Number(size[1]);
    cache.set(`${ref}:${rel}`, out.toString('utf8', offset, end));
    offset = end + 1;
  }
}

function reversePatchHunksToBase(
  newContent: string | undefined,
  hunks: ParsedFileDiff['hunks'],
): string | null {
  if (newContent === undefined) return null;
  if (!hunks || hunks.length === 0) return newContent;

  const newLines = newContent.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let cursor = 0;

  for (const hunk of hunks) {
    const targetStart =
      hunk.newCount === 0
        ? Math.max(0, Math.min(hunk.newStart, newLines.length))
        : Math.max(0, Math.min(hunk.newStart - 1, newLines.length));
    if (targetStart < cursor) return null;
    for (let i = cursor; i < targetStart; i++) {
      out.push(newLines[i]);
    }
    cursor = targetStart;

    for (const l of hunk.lines) {
      if (l.type === 'context') {
        if (cursor >= newLines.length || newLines[cursor] !== l.content) {
          return null;
        }
        out.push(l.content);
        cursor++;
      } else if (l.type === 'add') {
        if (cursor >= newLines.length || newLines[cursor] !== l.content) {
          return null;
        }
        cursor++;
      } else if (l.type === 'del') {
        out.push(l.content);
      }
    }
  }

  for (let i = cursor; i < newLines.length; i++) {
    out.push(newLines[i]);
  }
  return out.join('\n');
}

function reconstructDeletedBaseFromHunks(hunks: ParsedFileDiff['hunks']): string | null {
  if (!hunks || hunks.length === 0) return null;
  const out: string[] = [];
  for (const h of hunks) {
    for (const l of h.lines) {
      if (l.type === 'del' || l.type === 'context') {
        out.push(l.content);
      }
    }
  }
  return out.length > 0 ? out.join('\n') : null;
}

function checkDiskMatchesPrState(
  resolvedRoot: string,
  units: AngularUnit[],
  headRef?: string,
  isWorkingTree?: boolean,
): boolean {
  if (!isWorkingTree) {
    const safeHead = isSafeGitRef(headRef);
    if (safeHead && safeHead !== 'HEAD') {
      const headSha = resolveGitCommitShaSync(resolvedRoot, 'HEAD');
      const targetSha = resolveGitCommitShaSync(resolvedRoot, safeHead);
      if (headSha && targetSha && headSha !== targetSha) {
        return false;
      }
    }
  }

  for (const unit of units) {
    for (const f of unit.files) {
      const norm = f.path.replace(/\\/g, '/').replace(/^\.\//, '');
      if (!norm.endsWith('.ts') && !norm.endsWith('.tsx')) continue;
      const abs = path.resolve(resolvedRoot, norm);

      if (f.status === 'deleted') {
        if (fs.existsSync(abs)) return false;
        continue;
      }
      if (f.status === 'added') {
        if (!fs.existsSync(abs)) return false;
      }
      if (f.status === 'renamed') {
        if (!fs.existsSync(abs)) return false;
        if (f.oldPath) {
          const oldAbs = path.resolve(resolvedRoot, f.oldPath.replace(/\\/g, '/').replace(/^\.\//, ''));
          if (fs.existsSync(oldAbs)) return false;
        }
      }
      if (f.newContent !== undefined) {
        try {
          if (!fs.existsSync(abs)) return false;
          const diskText = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n');
          const prText = f.newContent.replace(/\r\n/g, '\n');
          if (diskText !== prText) return false;
        } catch {
          return false;
        }
      }
    }
  }

  return true;
}

function buildHeadVirtualOverlay(
  resolvedRoot: string,
  units: AngularUnit[],
  gitShowCache: Map<string, string | null>,
  headRef?: string,
  isWorkingTree?: boolean,
): VirtualFsOverlay {
  const overrides = new Map<string, string>();
  const deleted = new Set<string>();
  const extraRootFiles: string[] = [];

  const safeHead = !isWorkingTree ? isSafeGitRef(headRef) : undefined;
  let gitRef: string | undefined;
  if (safeHead && safeHead !== 'HEAD') {
    const headSha = resolveGitCommitShaSync(resolvedRoot, 'HEAD');
    const targetSha = resolveGitCommitShaSync(resolvedRoot, safeHead);
    if (headSha && targetSha && headSha !== targetSha) {
      gitRef = safeHead;
    }
  }

  for (const unit of units) {
    for (const f of unit.files) {
      const norm = f.path.replace(/\\/g, '/').replace(/^\.\//, '');
      const abs = path.resolve(resolvedRoot, norm);

      if (f.status === 'deleted') {
        deleted.add(abs);
        continue;
      }

      if (f.status === 'renamed' && f.oldPath) {
        const oldNorm = f.oldPath.replace(/\\/g, '/').replace(/^\.\//, '');
        deleted.add(path.resolve(resolvedRoot, oldNorm));
      }

      let content = f.newContent;
      if (content === undefined && norm.endsWith('.ts')) {
        // Pure-rename or noise .ts files may have omitted newContent in diff-parser
        if (gitRef) {
          content = gitShowFileCachedSync(resolvedRoot, gitRef, norm, gitShowCache) ?? undefined;
        }
        if (content === undefined && fs.existsSync(abs)) {
          try {
            content = fs.readFileSync(abs, 'utf8');
          } catch {
            // ignore
          }
        }
        if (content === undefined && f.status === 'renamed' && f.oldPath) {
          const oldNorm = f.oldPath.replace(/\\/g, '/').replace(/^\.\//, '');
          const oldAbs = path.resolve(resolvedRoot, oldNorm);
          if (fs.existsSync(oldAbs)) {
            try {
              content = fs.readFileSync(oldAbs, 'utf8');
            } catch {
              // ignore
            }
          }
        }
      }

      if (content !== undefined) {
        overrides.set(abs, content);
      }

      if (
        norm.endsWith('.ts') &&
        !norm.endsWith('.spec.ts') &&
        !norm.endsWith('.test.ts') &&
        !norm.endsWith('.d.ts')
      ) {
        extraRootFiles.push(abs);
      }
    }
  }

  return { overrides, deleted, extraRootFiles, gitRef };
}

function resolveGitBaseRefSync(
  resolvedRoot: string,
  baseRef?: string,
  headRef?: string,
): string | undefined {
  const safeBase = isSafeGitRef(baseRef);
  if (!safeBase) return undefined;

  const candidates = safeBase.startsWith('origin/') ? [safeBase] : [safeBase, `origin/${safeBase}`];
  const safeHead = isSafeGitRef(headRef);

  for (const cand of candidates) {
    if (!resolveGitCommitShaSync(resolvedRoot, cand)) continue;
    // If headRef is also a valid ref (different from cand), prefer merge-base so base matches `base...head`
    if (safeHead && safeHead !== cand) {
      try {
        const mb = execFileSync('git', ['merge-base', cand, safeHead], {
          cwd: resolvedRoot,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 3000,
          windowsHide: true,
        }).trim();
        if (mb) return mb;
      } catch {
        // fall back to cand itself
      }
    }
    return cand;
  }
  return undefined;
}

const gitTreeFilesCache = new Map<string, string[]>();

function listGitTreeFilesSync(
  resolvedRoot: string,
  ref: string,
): { ok: boolean; files: string[] } {
  const resolvedSha = resolveGitCommitShaSync(resolvedRoot, ref) ?? ref;
  const key = `${resolvedRoot}::${resolvedSha}`;
  const cached = gitTreeFilesCache.get(key);
  if (cached) return { ok: true, files: cached };
  try {
    const stdout = execFileSync(
      'git',
      ['-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', ref],
      {
        cwd: resolvedRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 16 * 1024 * 1024,
        timeout: 5000,
        windowsHide: true,
      },
    );
    const files = stdout
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/\\/g, '/').replace(/^\.\//, ''))
      .filter(Boolean);
    if (gitTreeFilesCache.size > 32) {
      gitTreeFilesCache.clear();
    }
    gitTreeFilesCache.set(key, files);
    return { ok: true, files };
  } catch {
    return { ok: false, files: [] };
  }
}

function normalizeTsConfigGlobPattern(rawPattern: string, isExclude: boolean): string[] {
  const cleaned = rawPattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!cleaned) return ['**/*'];

  const hasGlob = /[*?]/.test(cleaned);
  const lastSeg = cleaned.split('/').pop() ?? cleaned;
  const looksLikeFile = lastSeg.includes('.');

  if (hasGlob) {
    return isExclude && !cleaned.includes('/') ? [cleaned, `**/${cleaned}`] : [cleaned];
  }
  if (looksLikeFile) {
    return isExclude && !cleaned.includes('/') ? [cleaned, `**/${cleaned}`] : [cleaned];
  }
  // Directory pattern (e.g. "src" or "node_modules")
  if (isExclude) {
    return [`${cleaned}/**`, `**/${cleaned}/**`, cleaned];
  }
  return [`${cleaned}/**/*`, cleaned];
}

function matchesTsConfigPatterns(
  relPath: string,
  includes: readonly string[],
  excludes: readonly string[] | undefined,
): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm || norm.startsWith('../')) return false;

  // Always exclude node_modules / .git by default unless explicitly included
  if (
    (norm.startsWith('node_modules/') ||
      norm.includes('/node_modules/') ||
      norm.startsWith('.git/') ||
      norm.includes('/.git/')) &&
    !includes.some((p) => p.includes('node_modules'))
  ) {
    return false;
  }

  if (excludes && excludes.length > 0) {
    for (const ex of excludes) {
      for (const expanded of normalizeTsConfigGlobPattern(ex, true)) {
        const mm = new Minimatch(expanded, { dot: true, nocase: process.platform === 'win32' });
        if (mm.match(norm)) return false;
      }
    }
  }

  if (includes.length === 0) return true;
  for (const inc of includes) {
    for (const expanded of normalizeTsConfigGlobPattern(inc, false)) {
      const mm = new Minimatch(expanded, { dot: true, nocase: process.platform === 'win32' });
      if (mm.match(norm)) return true;
    }
  }
  return false;
}

function buildBaseVirtualOverlay(
  resolvedRoot: string,
  units: AngularUnit[],
  gitShowCache: Map<string, string | null>,
  baseRef?: string,
  headRef?: string,
  diskMatchesPr = false,
): VirtualFsOverlay {
  const overrides = new Map<string, string>();
  const deleted = new Set<string>();
  const extraRootFiles: string[] = [];
  const safeBase = isSafeGitRef(baseRef);
  const resolvedBaseRef = resolveGitBaseRefSync(resolvedRoot, baseRef, headRef);

  // Use gitRef for non-PR base files when resolvedBaseRef differs from current HEAD
  let gitRef: string | undefined;
  if (resolvedBaseRef) {
    const headSha = resolveGitCommitShaSync(resolvedRoot, 'HEAD');
    const baseSha = resolveGitCommitShaSync(resolvedRoot, resolvedBaseRef);
    if (headSha && baseSha && headSha !== baseSha) {
      gitRef = resolvedBaseRef;
    }
  }

  const readBaseFromGit = (targetRel: string): string | null => {
    if (resolvedBaseRef) {
      const fromResolved = gitShowFileCachedSync(resolvedRoot, resolvedBaseRef, targetRel, gitShowCache);
      if (fromResolved !== null) return fromResolved;
    }
    if (safeBase && safeBase !== resolvedBaseRef) {
      const fromDirect = gitShowFileCachedSync(resolvedRoot, safeBase, targetRel, gitShowCache);
      if (fromDirect !== null) return fromDirect;
      if (!safeBase.startsWith('origin/')) {
        const fromOrigin = gitShowFileCachedSync(
          resolvedRoot,
          `origin/${safeBase}`,
          targetRel,
          gitShowCache,
        );
        if (fromOrigin !== null) return fromOrigin;
      }
    }
    return null;
  };

  const loadBaseFile = (f: ParsedFileDiff, targetRel: string): string | null => {
    if (resolvedBaseRef || safeBase) {
      const fromGit = readBaseFromGit(targetRel);
      if (fromGit !== null) return fromGit;
    }
    if (f.status === 'deleted') {
      const fromHunks = reconstructDeletedBaseFromHunks(f.hunks);
      if (fromHunks !== null) return fromHunks;
    } else {
      const reversed = reversePatchHunksToBase(f.newContent, f.hunks);
      if (reversed !== null) return reversed;
    }
    // CRITICAL (DESK-C04): When reversePatchHunksToBase fails on a modified file AND baseRef was provided
    // (or disk holds the PR/healed worktree file), NEVER fall back to reading the broken worktree file on disk!
    const isPureRename = f.status === 'renamed' && f.additions === 0 && f.deletions === 0;
    if (!isPureRename && (Boolean(safeBase) || diskMatchesPr)) {
      return null;
    }
    // Pure rename or fallback when disk holds the original base file
    const absTarget = path.resolve(resolvedRoot, targetRel);
    if (fs.existsSync(absTarget)) {
      try {
        return fs.readFileSync(absTarget, 'utf8');
      } catch {
        // ignore
      }
    }
    if (f.status === 'renamed') {
      const absNew = path.resolve(resolvedRoot, f.path.replace(/\\/g, '/').replace(/^\.\//, ''));
      if (fs.existsSync(absNew)) {
        try {
          return fs.readFileSync(absNew, 'utf8');
        } catch {
          // ignore
        }
      }
    }
    return null;
  };

  for (const unit of units) {
    for (const f of unit.files) {
      const norm = f.path.replace(/\\/g, '/').replace(/^\.\//, '');
      const abs = path.resolve(resolvedRoot, norm);

      if (f.status === 'added') {
        deleted.add(abs);
        continue;
      }

      if (f.status === 'deleted') {
        const baseContent = loadBaseFile(f, norm);
        if (baseContent !== null) {
          overrides.set(abs, baseContent);
          if (
            norm.endsWith('.ts') &&
            !norm.endsWith('.spec.ts') &&
            !norm.endsWith('.test.ts') &&
            !norm.endsWith('.d.ts')
          ) {
            extraRootFiles.push(abs);
          }
        }
        continue;
      }

      if (f.status === 'renamed') {
        deleted.add(abs);
        if (f.oldPath) {
          const oldNorm = f.oldPath.replace(/\\/g, '/').replace(/^\.\//, '');
          const oldAbs = path.resolve(resolvedRoot, oldNorm);
          const baseContent = loadBaseFile(f, oldNorm);
          if (baseContent !== null) {
            overrides.set(oldAbs, baseContent);
            if (
              oldNorm.endsWith('.ts') &&
              !oldNorm.endsWith('.spec.ts') &&
              !oldNorm.endsWith('.test.ts') &&
              !oldNorm.endsWith('.d.ts')
            ) {
              extraRootFiles.push(oldAbs);
            }
          }
        }
        continue;
      }

      // modified
      const baseContent = loadBaseFile(f, norm);
      if (baseContent !== null) {
        overrides.set(abs, baseContent);
      } else if (Boolean(safeBase) || diskMatchesPr) {
        // Could not reconstruct base content for this modified file while disk holds PR/healed state:
        // exclude it from base program rather than letting disk's PR/healed errors suppress real regressions!
        deleted.add(abs);
      }
    }
  }

  return { overrides, deleted, extraRootFiles, gitRef };
}

/**
 * Packages whose installed major version differs from the one this commit asks for.
 * Errors in files importing them describe the local install, not the pull request.
 */
function driftedPackages(program: ts.Program, resolvedRoot: string, configPath: string): Map<string, string> {
  const drifted = new Map<string, string>();
  const host = program as ts.Program & { prismReadFile?: (file: string) => string | undefined };
  const major = (version: string): string | undefined => {
    const m = /^[~^=v\s]*(\d+)\.(\d+)/.exec(version);
    return m ? (m[1] === '0' ? `0.${m[2]}` : m[1]) : undefined;
  };
  for (let dir = path.dirname(configPath); ; dir = path.dirname(dir)) {
    try {
      const manifest = JSON.parse(host.prismReadFile?.(path.join(dir, 'package.json')) ?? '{}');
      for (const [name, range] of Object.entries({ ...manifest.devDependencies, ...manifest.dependencies })) {
        const installedAt = path.join(dir, 'node_modules', name, 'package.json');
        if (typeof range !== 'string' || !fs.existsSync(installedAt)) continue;
        const wanted = major(range);
        const actual = major(String(JSON.parse(fs.readFileSync(installedAt, 'utf8')).version));
        if (wanted && actual && wanted !== actual) drifted.set(name, `${name} (cần ${range})`);
      }
    } catch {
      // An unreadable manifest gives no evidence of drift.
    }
    if (dir === resolvedRoot || !dir.startsWith(resolvedRoot + path.sep)) return drifted;
  }
}

function importsAny(file: ts.SourceFile, packages: Map<string, string>): boolean {
  return packages.size > 0 && file.statements.some((statement) => {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) return false;
    const spec = statement.moduleSpecifier.text;
    return [...packages.keys()].some((name) => spec === name || spec.startsWith(name + '/'));
  });
}

/** TypeScript prints union members in creation order, which differs between two programs. */
function diagnosticKey(filePath: string, code: string, message: string): string {
  const stable = message.replace(/'[^']*\|[^']*'/g, (type) => (type.match(/[\w$.]+/g) ?? []).sort().join(' '));
  return `${filePath}||${code}||${stable}`;
}

const TEST_FILE_RE = /(?:\.(?:spec|test|cy|e2e)\.[cm]?[jt]sx?|(?:^|\/)__tests__\/.*)$/i;
const TEST_GLOBAL_RE =
  /Cannot find (?:name|namespace) '(?:describe|x?it|test|expect|suite|beforeEach|afterEach|beforeAll|afterAll|jasmine|spyOn(?:Property|AllFunctions)?|expectAsync|jest|vi|cy|Cypress|fail|pending|fdescribe|fit|xdescribe)'/;

/** An application tsconfig without `types` cannot know the test runner's globals. */
function isTestRunnerGlobal(d: ts.Diagnostic): boolean {
  return Boolean(
    d.file &&
      [2304, 2503, 2552, 2582, 2593].includes(d.code) &&
      TEST_FILE_RE.test(d.file.fileName.replace(/\\/g, '/')) &&
      TEST_GLOBAL_RE.test(ts.flattenDiagnosticMessageText(d.messageText, ' ')),
  );
}

function shouldIgnoreMissingLibDiagnostic(
  d: ts.Diagnostic,
  hasNodeModules: boolean,
  hasAngularCore: boolean,
  hasRxjs: boolean,
  pathConfig: CompilerPathConfig,
): boolean {
  if (isTestRunnerGlobal(d)) return true;
  // When running with synthetic virtual shims (no local @angular/core or rxjs),
  // ignore TS2305 on shimmed '@angular/*' or 'rxjs*' modules so rare unshimmed exports don't fail PRs.
  if (d.code === 2305 && (!hasAngularCore || !hasRxjs)) {
    const msg = ts.flattenDiagnosticMessageText(d.messageText, ' ');
    if (!hasAngularCore && /Module ['"]@angular\/[^'"]+['"] has no exported member/i.test(msg)) {
      return true;
    }
    if (!hasRxjs && /Module ['"]rxjs(?:\/[^'"]+)?['"] has no exported member/i.test(msg)) {
      return true;
    }
  }

  if (hasNodeModules || !MISSING_LIB_NOISE_CODES.has(d.code)) {
    return false;
  }
  // NEVER swallow TS2307 when the unresolved module is a relative import (`./`, `../`, `/`)
  // or a configured tsconfig path alias (catches deleted/renamed internal files in Strategy B!)
  if (d.code === 2307) {
    const msg = ts.flattenDiagnosticMessageText(d.messageText, ' ');
    const modMatch = msg.match(/Cannot find module ['"]([^'"]+)['"]/);
    const spec = modMatch?.[1] ?? '';
    if (
      spec.startsWith('./') ||
      spec.startsWith('../') ||
      spec.startsWith('/') ||
      matchesConfiguredPathAlias(spec, pathConfig)
    ) {
      return false;
    }
  }
  return true;
}

function createVirtualTsProgram(
  resolvedRoot: string,
  configPath: string,
  overlay: VirtualFsOverlay,
  gitShowCache: Map<string, string | null>,
  oldProgram?: ts.Program,
): {
  ok: boolean;
  program?: ts.Program;
  hasNodeModules: boolean;
  hasAngularCore: boolean;
  hasRxjs: boolean;
  pathConfig: CompilerPathConfig;
  error?: string;
} {
  const fsKey = (p: string): string =>
    ts.sys.useCaseSensitiveFileNames ? path.resolve(p) : path.resolve(p).toLowerCase();

  const overrideMap = new Map<string, string>();
  for (const [absPath, content] of overlay.overrides.entries()) {
    overrideMap.set(fsKey(absPath), content);
  }
  const deletedSet = new Set<string>();
  for (const absPath of overlay.deleted) {
    deletedSet.add(fsKey(absPath));
  }

  // Enumerate gitRef-tracked files once so headRef-only / baseRef-only files are discovered
  // without spawning hundreds of failing `git show` subprocesses during TS module resolution.
  const gitTreeResult = overlay.gitRef
    ? listGitTreeFilesSync(resolvedRoot, overlay.gitRef)
    : { ok: false, files: [] as string[] };
  const gitTreeLoaded = Boolean(overlay.gitRef && gitTreeResult.ok);
  const gitTreeAbsList: string[] = [];
  const gitTreeRelByKey = new Map<string, string>();
  for (const rel of gitTreeResult.files) {
    const abs = path.resolve(resolvedRoot, rel);
    gitTreeAbsList.push(abs);
    gitTreeRelByKey.set(fsKey(abs), rel);
  }

  if (gitTreeLoaded && overlay.gitRef) {
    const projectDir = normalizeRelativePath(resolvedRoot, path.dirname(configPath));
    const prefix = projectDir && projectDir !== '.' ? `${projectDir}/` : '';
    preloadGitFiles(
      resolvedRoot,
      overlay.gitRef,
      gitTreeResult.files.filter((rel) => rel.startsWith(prefix) && /\.(?:[cm]?tsx?|json)$/i.test(rel)),
      gitShowCache,
    );
  }

  const readFromGitFallback = (absFile: string): string | undefined => {
    if (!overlay.gitRef) return undefined;
    if (gitTreeLoaded) {
      const exactRel = gitTreeRelByKey.get(fsKey(absFile));
      if (!exactRel) return undefined;
      const content = gitShowFileCachedSync(resolvedRoot, overlay.gitRef, exactRel, gitShowCache);
      // The commit does contain this file: silently using another branch's copy would invent errors.
      if (content === null) throw new Error(`Không đọc được ${exactRel} tại ${overlay.gitRef}`);
      return content;
    }
    const rel = normalizeRelativePath(resolvedRoot, absFile);
    if (
      !rel ||
      rel.startsWith('../') ||
      rel.startsWith('node_modules/') ||
      rel.includes('/node_modules/') ||
      rel.startsWith('.git/') ||
      rel.includes('/.git/')
    ) {
      return undefined;
    }
    const content = gitShowFileCachedSync(resolvedRoot, overlay.gitRef, rel, gitShowCache);
    return content ?? undefined;
  };

  const readConfigText = (fileName: string): string | undefined => {
    const abs = path.resolve(fileName);
    const key = fsKey(abs);
    if (deletedSet.has(key)) return undefined;
    const overridden = overrideMap.get(key);
    if (overridden !== undefined) return overridden;
    if (overlay.gitRef) {
      const fromGit = readFromGitFallback(abs);
      if (fromGit !== undefined) return fromGit;
    }
    return ts.sys.readFile(fileName);
  };

  const configFile = ts.readConfigFile(configPath, readConfigText);
  if (configFile.error) {
    return {
      ok: false,
      hasNodeModules: false,
      hasAngularCore: false,
      hasRxjs: false,
      pathConfig: { baseUrl: '.', aliases: [] },
      error: ts.flattenDiagnosticMessageText(configFile.error.messageText, ' '),
    };
  }

  const parseConfigHost: ts.ParseConfigHost = {
    useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
    fileExists: (fileName) => {
      const abs = path.resolve(fileName);
      const key = fsKey(abs);
      if (deletedSet.has(key)) return false;
      if (overrideMap.has(key)) return true;
      if (gitTreeLoaded) {
        if (gitTreeRelByKey.has(key)) return true;
      }
      return ts.sys.fileExists(fileName);
    },
    readFile: (fileName) => {
      const abs = path.resolve(fileName);
      const key = fsKey(abs);
      if (deletedSet.has(key)) return undefined;
      const overridden = overrideMap.get(key);
      if (overridden !== undefined) return overridden;
      if (gitTreeLoaded && gitTreeRelByKey.has(key)) {
        return readFromGitFallback(abs);
      }
      return ts.sys.readFile(fileName);
    },
    readDirectory: (rootDir, extensions, excludes, includes, depth) => {
      const resolvedDir = path.resolve(rootDir);
      const matched = new Set<string>();

      const hasMatchingExt = (filePath: string): boolean => {
        if (!extensions || extensions.length === 0) return true;
        const lower = filePath.toLowerCase();
        return extensions.some((ext) => lower.endsWith(ext.toLowerCase()));
      };

      const addIfMatched = (absPath: string): void => {
        if (deletedSet.has(fsKey(absPath))) return;
        if (!hasMatchingExt(absPath)) return;
        const relToDir = path.relative(resolvedDir, absPath).replace(/\\/g, '/');
        if (!relToDir || relToDir.startsWith('../') || path.isAbsolute(relToDir)) return;
        if (matchesTsConfigPatterns(relToDir, includes, excludes)) {
          matched.add(absPath);
        }
      };

      if (overlay.gitRef && gitTreeAbsList.length > 0) {
        // Use exact files from gitRef + virtual overrides (excluding stale files from another disk branch)
        for (const absPath of gitTreeAbsList) {
          addIfMatched(absPath);
        }
      } else {
        for (const f of ts.sys.readDirectory(rootDir, extensions, excludes, includes, depth)) {
          const abs = path.resolve(f);
          if (!deletedSet.has(fsKey(abs))) {
            matched.add(abs);
          }
        }
      }

      // Also include newly added/modified virtual overlay files matching tsconfig include/exclude
      for (const absPath of overlay.overrides.keys()) {
        addIfMatched(path.resolve(absPath));
      }

      return Array.from(matched);
    },
  };

  const parsed = ts.parseJsonConfigFileContent(
    configFile.config,
    parseConfigHost,
    path.dirname(configPath),
  );

  // CRITICAL (DESK-C04): Surface fatal tsconfig errors (TS18003, TS5023, TS5083, TS6053, etc.)
  // instead of silently treating a broken tsconfig as 0 compiler errors!
  const fatalConfigErr = parsed.errors.find((e) => e.category === ts.DiagnosticCategory.Error);
  if (fatalConfigErr) {
    return {
      ok: false,
      hasNodeModules: false,
      hasAngularCore: false,
      hasRxjs: false,
      pathConfig: { baseUrl: '.', aliases: [] },
      error: `TS${fatalConfigErr.code}: ${ts.flattenDiagnosticMessageText(fatalConfigErr.messageText, ' ')}`,
    };
  }

  const compilerOptions: ts.CompilerOptions = {
    ...parsed.options,
    noEmit: true,
    skipLibCheck: true,
  };
  const pathConfig = buildPathConfigFromCompilerOptions(resolvedRoot, compilerOptions);

  // Packages may be installed beside a nested project rather than at the repository root.
  const installed = (...segments: string[]): boolean => {
    for (let dir = path.dirname(configPath); ; dir = path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, 'node_modules', ...segments))) return true;
      if (dir === resolvedRoot || !dir.startsWith(resolvedRoot + path.sep)) return false;
    }
  };
  const hasNodeModules = installed();
  const hasAngularCore = installed('@angular', 'core');
  const hasRxjs = installed('rxjs');

  const virtualShimContent =
    (!hasAngularCore ? VIRTUAL_ANGULAR_ONLY_SHIM_CONTENT : '') +
    (!hasRxjs ? VIRTUAL_RXJS_SHIM_CONTENT : '');
  const useVirtualShim = virtualShimContent.length > 0;

  const virtualShimPath = path.resolve(resolvedRoot, VIRTUAL_SHIM_BASENAME);
  const virtualShimKey = fsKey(virtualShimPath);
  const rootSet = new Set<string>();
  for (const f of parsed.fileNames) {
    const abs = path.resolve(f);
    if (!deletedSet.has(fsKey(abs))) {
      rootSet.add(abs);
    }
  }
  for (const extra of overlay.extraRootFiles) {
    const abs = path.resolve(extra);
    // Retain all virtual files for imports, but never add sibling packages as entry points.
    if (path.dirname(configPath) !== resolvedRoot && !abs.startsWith(path.dirname(configPath) + path.sep)) continue;
    if (!deletedSet.has(fsKey(abs))) {
      rootSet.add(abs);
    }
  }
  if (useVirtualShim) {
    rootSet.add(virtualShimPath);
  }

  const baseHost = ts.createCompilerHost(compilerOptions);
  const origGetSourceFile = baseHost.getSourceFile.bind(baseHost);
  const origFileExists = baseHost.fileExists.bind(baseHost);
  const origReadFile = baseHost.readFile.bind(baseHost);
  const origDirectoryExists = baseHost.directoryExists?.bind(baseHost);
  const origRealpath = baseHost.realpath?.bind(baseHost);

  // Collect all ancestor directories of virtual overlay AND gitRef files so TypeScript's module resolver
  // resolves relative imports inside newly added PR / headRef-only directories that do not exist on disk!
  const virtualDirs = new Set<string>();
  const registerAncestors = (absFile: string): void => {
    let dir = path.dirname(absFile);
    while (dir) {
      const dirKey = fsKey(dir);
      if (virtualDirs.has(dirKey)) break;
      virtualDirs.add(dirKey);
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  };
  for (const absFile of overlay.overrides.keys()) {
    registerAncestors(path.resolve(absFile));
  }
  for (const absFile of gitTreeAbsList) {
    registerAncestors(absFile);
  }

  baseHost.directoryExists = (dirName) => {
    const dirKey = fsKey(dirName);
    if (virtualDirs.has(dirKey)) return true;
    return origDirectoryExists ? origDirectoryExists(dirName) : false;
  };

  if (origRealpath) {
    baseHost.realpath = (p) => {
      const abs = path.resolve(p);
      const key = fsKey(abs);
      if (
        overrideMap.has(key) ||
        gitTreeRelByKey.has(key) ||
        virtualDirs.has(key) ||
        (useVirtualShim && key === virtualShimKey)
      ) {
        return abs;
      }
      return origRealpath(p);
    };
  }

  baseHost.fileExists = (fileName) => {
    const abs = path.resolve(fileName);
    const key = fsKey(abs);
    if (deletedSet.has(key)) return false;
    if (overrideMap.has(key)) return true;
    if (useVirtualShim && key === virtualShimKey) return true;
    if (overlay.gitRef) {
      if (gitTreeLoaded) {
        if (gitTreeRelByKey.has(key)) return true;
      } else if (readFromGitFallback(abs) !== undefined) {
        return true;
      }
    }
    return origFileExists(fileName);
  };

  baseHost.readFile = (fileName) => {
    const abs = path.resolve(fileName);
    const key = fsKey(abs);
    if (deletedSet.has(key)) return undefined;
    const overridden = overrideMap.get(key);
    if (overridden !== undefined) return overridden;
    if (useVirtualShim && key === virtualShimKey) return virtualShimContent;
    if (overlay.gitRef) {
      const fromGit = readFromGitFallback(abs);
      if (fromGit !== undefined) return fromGit;
    }
    return origReadFile(fileName);
  };

  baseHost.getSourceFile = (fileName, languageVersion, onError, shouldCreateNew) => {
    const abs = path.resolve(fileName);
    const key = fsKey(abs);
    if (deletedSet.has(key)) return undefined;
    const overridden = overrideMap.get(key);
    if (overridden !== undefined) {
      return ts.createSourceFile(fileName, overridden, languageVersion, true);
    }
    if (useVirtualShim && key === virtualShimKey) {
      return ts.createSourceFile(fileName, virtualShimContent, languageVersion, true);
    }
    if (overlay.gitRef) {
      const fromGit = readFromGitFallback(abs);
      if (fromGit !== undefined) {
        return ts.createSourceFile(fileName, fromGit, languageVersion, true);
      }
    }
    return origGetSourceFile(fileName, languageVersion, onError, shouldCreateNew);
  };

  const program = ts.createProgram({
    rootNames: Array.from(rootSet),
    options: compilerOptions,
    host: baseHost,
    oldProgram,
  });

  Object.assign(program, { prismReadFile: (file: string) => baseHost.readFile(file) });
  return { ok: true, program, hasNodeModules, hasAngularCore, hasRxjs, pathConfig };
}

/** Same repository overlay as the compiler check, also for CLI-checked runs and saved previews. */
export function ruleProgram(repoPath: string, units: AngularUnit[], headRef?: string): ts.Program | undefined {
  const root = path.resolve(repoPath);
  const config = reviewConfig(root, units);
  if (!config) return;
  const cache = new Map<string, string | null>();
  const overlay = buildHeadVirtualOverlay(root, units, cache, headRef, !headRef);
  if (headRef && isSafeGitRef(headRef) && resolveGitCommitShaSync(root, headRef)) {
    // Even when HEAD matches, disk may have unrelated unstaged edits.
    overlay.gitRef = headRef;
  }
  return createVirtualTsProgram(root, config.fullPath, overlay, cache).program;
}

function runStrategyBInProcess(
  resolvedRoot: string,
  configPath: string,
  prIndex: PrUnitSymbolIndex,
  headOverlay: VirtualFsOverlay,
  gitShowCache: Map<string, string | null>,
): {
  ok: boolean;
  diagnostics: ParsedDiagnostic[];
  program?: ts.Program;
  pathConfig?: CompilerPathConfig;
  dependencyDrift?: string[];
  error?: string;
} {
  const created = createVirtualTsProgram(resolvedRoot, configPath, headOverlay, gitShowCache);
  if (!created.ok || !created.program) {
    return {
      ok: false,
      diagnostics: [],
      error: created.error,
    };
  }

  const { program, hasNodeModules, hasAngularCore, hasRxjs, pathConfig } = created;
  const checker = program.getTypeChecker();
  const rawDiagnostics = ts.getPreEmitDiagnostics(program);
  const drifted = driftedPackages(program, resolvedRoot, configPath);
  const diagnostics: ParsedDiagnostic[] = [];

  for (const d of rawDiagnostics) {
    if (d.category !== ts.DiagnosticCategory.Error || !d.file) continue;
    if (path.basename(d.file.fileName) === VIRTUAL_SHIM_BASENAME) continue;
    if (shouldIgnoreMissingLibDiagnostic(d, hasNodeModules, hasAngularCore, hasRxjs, pathConfig)) {
      continue;
    }
    if (importsAny(d.file, drifted)) continue;

    const filePath = normalizeRelativePath(resolvedRoot, d.file.fileName);
    const pos = d.file.getLineAndCharacterOfPosition(d.start ?? 0);
    const line = pos.line + 1;
    const column = pos.character + 1;
    const code = `TS${d.code}`;
    const message = ts.flattenDiagnosticMessageText(d.messageText, ' ');

    const attributed = attributeDiagnosticWithTypeChecker(
      d,
      program,
      checker,
      resolvedRoot,
      prIndex,
      message,
      pathConfig,
    );
    diagnostics.push({
      filePath,
      line,
      column,
      code,
      message,
      attributedByTypeChecker: true,
      ...(attributed.files.size > 0 ? { causedByPrFiles: attributed.files } : {}),
      ...(attributed.symbols.size > 0 ? { causedBySymbols: attributed.symbols } : {}),
    });
  }

  return { ok: true, diagnostics, program, pathConfig, dependencyDrift: [...drifted.values()] };
}

function filterPreExistingBaseDiagnostics(
  resolvedRoot: string,
  configPath: string,
  headDiagnostics: ParsedDiagnostic[],
  units: AngularUnit[],
  gitShowCache: Map<string, string | null>,
  baseRef?: string,
  headRef?: string,
  diskMatchesPr = false,
  oldProgram?: ts.Program,
  report?: (diagnostics: ParsedDiagnostic[]) => void,
): ParsedDiagnostic[] {
  if (headDiagnostics.length === 0) return headDiagnostics;

  const baseOverlay = buildBaseVirtualOverlay(
    resolvedRoot,
    units,
    gitShowCache,
    baseRef,
    headRef,
    diskMatchesPr,
  );
  const created = createVirtualTsProgram(
    resolvedRoot,
    configPath,
    baseOverlay,
    gitShowCache,
    oldProgram,
  );
  if (!created.ok || !created.program) {
    return headDiagnostics;
  }

  const { program: baseProgram, hasNodeModules, hasAngularCore, hasRxjs, pathConfig } = created;
  const baseSfByRel = new Map<string, ts.SourceFile>();
  for (const sf of baseProgram.getSourceFiles()) {
    const rel = normalizeRelativePath(resolvedRoot, sf.fileName);
    if (rel && !rel.startsWith('../')) {
      baseSfByRel.set(rel, sf);
    }
  }

  const errorFiles = new Set(headDiagnostics.map((d) => d.filePath));
  const baseFingerprints = new Map<string, number>();

  for (const relPath of errorFiles) {
    const baseSf = baseSfByRel.get(relPath);
    if (!baseSf) continue; // brand-new PR file did not exist in base -> 0 pre-existing errors

    const baseFileDiags = ts.getPreEmitDiagnostics(baseProgram, baseSf);
    for (const d of baseFileDiags) {
      if (d.category !== ts.DiagnosticCategory.Error || !d.file) continue;
      if (path.basename(d.file.fileName) === VIRTUAL_SHIM_BASENAME) continue;
      if (shouldIgnoreMissingLibDiagnostic(d, hasNodeModules, hasAngularCore, hasRxjs, pathConfig)) {
        continue;
      }

      const msg = ts.flattenDiagnosticMessageText(d.messageText, ' ');
      const fp = diagnosticKey(relPath, `TS${d.code}`, msg);
      baseFingerprints.set(fp, (baseFingerprints.get(fp) ?? 0) + 1);
    }
  }

  if (baseFingerprints.size === 0) {
    report?.(headDiagnostics);
    return headDiagnostics;
  }

  // Consume existing errors on untouched lines before identical errors introduced above them.
  const added = new Map<string, Set<number>>();
  for (const unit of units) for (const file of unit.files) {
    const lines = new Set<number>();
    for (const hunk of file.hunks) for (const line of hunk.lines) {
      if (line.type === 'add' && line.newLineNumber) lines.add(line.newLineNumber);
    }
    added.set(file.path, lines);
  }
  const onAdded = (d: ParsedDiagnostic) => Number(added.get(d.filePath)?.has(d.line) ?? false);

  const filtered: ParsedDiagnostic[] = [];
  for (const diag of [...headDiagnostics].sort((a, b) => onAdded(a) - onAdded(b))) {
    const fp = diagnosticKey(diag.filePath, diag.code, diag.message);
    const remaining = baseFingerprints.get(fp) ?? 0;
    if (remaining > 0) {
      baseFingerprints.set(fp, remaining - 1);
      continue;
    }
    filtered.push(diag);
  }

  report?.(filtered);
  return filtered;
}

interface PrUnitSymbolIndex {
  prFilePaths: Set<string>;
  unitOwnFiles: Map<string, Set<string>>;
  unitExportedSymbols: Map<string, Set<string>>;
  symbolToPrFiles: Map<string, Set<string>>;
  memberToPrFiles: Map<string, Set<string>>;
}

function buildPrUnitSymbolIndex(
  units: AngularUnit[],
  resolvedRoot?: string,
  gitShowCache?: Map<string, string | null>,
  baseRef?: string,
): PrUnitSymbolIndex {
  const prFilePaths = new Set<string>();
  const unitOwnFiles = new Map<string, Set<string>>();
  const unitExportedSymbols = new Map<string, Set<string>>();
  const symbolToPrFiles = new Map<string, Set<string>>();
  const memberToPrFiles = new Map<string, Set<string>>();

  const recordSymbol = (sym: string, filePath: string, unitSymSet: Set<string>): void => {
    if (!sym || sym.length < 2) return;
    unitSymSet.add(sym);
    let set = symbolToPrFiles.get(sym);
    if (!set) {
      set = new Set<string>();
      symbolToPrFiles.set(sym, set);
    }
    set.add(filePath);
  };

  const recordMember = (member: string, filePath: string): void => {
    if (!member || member.length < 2) return;
    let set = memberToPrFiles.get(member);
    if (!set) {
      set = new Set<string>();
      memberToPrFiles.set(member, set);
    }
    set.add(filePath);
  };

  const indexSourceExports = (content: string, norm: string, unitSyms: Set<string>): void => {
    try {
      const sf = ts.createSourceFile(norm, content, ts.ScriptTarget.Latest, true);
      for (const stmt of sf.statements) {
        // Also handle `export { foo, bar as baz }` (single-line or multi-line!)
        if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
          for (const el of stmt.exportClause.elements) {
            recordSymbol(el.name.text, norm, unitSyms);
          }
          continue;
        }
        const isExported =
          ts.canHaveModifiers(stmt) &&
          Boolean(ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
        if (!isExported) continue;

        if (ts.isClassDeclaration(stmt) && stmt.name) {
          recordSymbol(stmt.name.text, norm, unitSyms);
          for (const m of stmt.members) {
            if (
              (ts.isMethodDeclaration(m) ||
                ts.isPropertyDeclaration(m) ||
                ts.isGetAccessorDeclaration(m) ||
                ts.isSetAccessorDeclaration(m)) &&
              m.name &&
              ts.isIdentifier(m.name)
            ) {
              recordMember(m.name.text, norm);
            }
          }
        } else if (ts.isInterfaceDeclaration(stmt)) {
          recordSymbol(stmt.name.text, norm, unitSyms);
          for (const m of stmt.members) {
            if (
              (ts.isPropertySignature(m) || ts.isMethodSignature(m)) &&
              m.name &&
              ts.isIdentifier(m.name)
            ) {
              recordMember(m.name.text, norm);
            }
          }
        } else if (
          (ts.isFunctionDeclaration(stmt) ||
            ts.isTypeAliasDeclaration(stmt) ||
            ts.isEnumDeclaration(stmt)) &&
          stmt.name
        ) {
          recordSymbol(stmt.name.text, norm, unitSyms);
        } else if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (ts.isIdentifier(decl.name)) {
              recordSymbol(decl.name.text, norm, unitSyms);
            }
          }
        }
      }
    } catch {
      // ignore parse errors on partial content
    }
  };

  const safeBase = resolvedRoot && gitShowCache ? resolveGitBaseRefSync(resolvedRoot, baseRef) : undefined;

  for (const unit of units) {
    const ownFiles = new Set<string>();
    const unitSyms = new Set<string>();
    unitOwnFiles.set(unit.id, ownFiles);
    unitExportedSymbols.set(unit.id, unitSyms);

    for (const f of unit.files) {
      const norm = f.path.replace(/\\/g, '/').replace(/^\.\//, '');
      ownFiles.add(norm);
      prFilePaths.add(norm);
      if (f.oldPath) {
        const normOld = f.oldPath.replace(/\\/g, '/').replace(/^\.\//, '');
        ownFiles.add(normOld);
        prFilePaths.add(normOld);
      }

      if (!norm.endsWith('.ts') && !norm.endsWith('.tsx')) continue;
      if (f.newContent) {
        indexSourceExports(f.newContent, norm, unitSyms);
      }

      // Also index exported symbols from the BASE revision (removed/renamed exports behind barrels!)
      if (f.status !== 'added' && f.deletions > 0) {
        let baseContent: string | null = null;
        if (f.status === 'deleted') {
          baseContent = reconstructDeletedBaseFromHunks(f.hunks);
        } else {
          baseContent = reversePatchHunksToBase(f.newContent, f.hunks);
        }
        if (baseContent === null && safeBase && resolvedRoot && gitShowCache) {
          const targetRel = f.oldPath ? f.oldPath.replace(/\\/g, '/').replace(/^\.\//, '') : norm;
          baseContent = gitShowFileCachedSync(resolvedRoot, safeBase, targetRel, gitShowCache);
        }
        if (baseContent) {
          indexSourceExports(baseContent, norm, unitSyms);
        } else {
          // Fallback: extract deleted export declarations from hunks
          const deletedText = f.hunks
            .flatMap((h) => h.lines.filter((l) => l.type !== 'add').map((l) => l.content))
            .join('\n');
          if (deletedText) {
            indexSourceExports(deletedText, norm, unitSyms);
          }
        }
      }
    }
  }

  return {
    prFilePaths,
    unitOwnFiles,
    unitExportedSymbols,
    symbolToPrFiles,
    memberToPrFiles,
  };
}

interface ParsedExternalFileBindings {
  sf: ts.SourceFile;
  /** Local imported identifier -> resolved PR file path (if imported from a PR file) */
  importedPrFileByIdent: Map<string, string>;
  /** Class field / constructor param / local variable -> type/token identifier name (e.g. api -> BaseApiService) */
  bindingTypeByVar: Map<string, string>;
}

function parseExternalFileBindings(
  relPath: string,
  content: string,
  index: PrUnitSymbolIndex,
  pathConfig?: CompilerPathConfig,
): ParsedExternalFileBindings {
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true);
  const importedPrFileByIdent = new Map<string, string>();
  const bindingTypeByVar = new Map<string, string>();

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    const resolvedPr = resolveModuleSpecifierToPrFile(relPath, spec, index.prFilePaths, pathConfig);
    const clause = stmt.importClause;
    if (!clause) continue;

    const bindIdent = (localName: string, exportedName: string): void => {
      if (resolvedPr) {
        importedPrFileByIdent.set(localName, resolvedPr);
        return;
      }
      // Fallback: match aliased import (e.g. `@core/services/base-api.service`) by exported symbol name
      const bySym = index.symbolToPrFiles.get(exportedName);
      if (bySym && bySym.size === 1) {
        importedPrFileByIdent.set(localName, Array.from(bySym)[0]);
      } else if (bySym && bySym.size > 1) {
        const cleanSpec = spec.replace(/\.(?:js|mjs|cjs|ts)$/, '');
        for (const candidate of bySym) {
          if (candidate.replace(/\.ts$/, '').endsWith(cleanSpec.replace(/^@[^/]+\//, ''))) {
            importedPrFileByIdent.set(localName, candidate);
            break;
          }
        }
      }
    };

    if (clause.name) {
      bindIdent(clause.name.text, clause.name.text);
    }
    if (clause.namedBindings) {
      if (ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          const exportedName = (el.propertyName ?? el.name).text;
          bindIdent(el.name.text, exportedName);
        }
      } else if (ts.isNamespaceImport(clause.namedBindings) && resolvedPr) {
        importedPrFileByIdent.set(clause.namedBindings.name.text, resolvedPr);
      }
    }
  }

  const visit = (node: ts.Node): void => {
    // Field or local initialized with `inject(Token)` or `new ClassName(...)`
    if (
      (ts.isPropertyDeclaration(node) || ts.isVariableDeclaration(node)) &&
      ts.isIdentifier(node.name)
    ) {
      const varName = node.name.text;
      if (node.type && ts.isTypeReferenceNode(node.type) && ts.isIdentifier(node.type.typeName)) {
        bindingTypeByVar.set(varName, node.type.typeName.text);
      } else if (node.initializer) {
        let init: ts.Expression = node.initializer;
        while (
          ts.isAsExpression(init) ||
          ts.isParenthesizedExpression(init) ||
          ts.isNonNullExpression(init)
        ) {
          init = init.expression;
        }
        if (
          ts.isCallExpression(init) &&
          ts.isIdentifier(init.expression) &&
          init.expression.text === 'inject' &&
          init.arguments[0] &&
          ts.isIdentifier(init.arguments[0])
        ) {
          bindingTypeByVar.set(varName, init.arguments[0].text);
        } else if (ts.isNewExpression(init) && ts.isIdentifier(init.expression)) {
          bindingTypeByVar.set(varName, init.expression.text);
        }
      }
    }

    // Constructor parameter DI: `constructor(private api: BaseApiService)`
    if (ts.isParameter(node) && ts.isIdentifier(node.name) && node.type) {
      if (ts.isTypeReferenceNode(node.type) && ts.isIdentifier(node.type.typeName)) {
        bindingTypeByVar.set(node.name.text, node.type.typeName.text);
      }
    }

    ts.forEachChild(node, visit);
  };
  visit(sf);

  return { sf, importedPrFileByIdent, bindingTypeByVar };
}

function attributeCliDiagnosticWithAst(
  diag: ParsedDiagnostic,
  bindings: ParsedExternalFileBindings,
  index: PrUnitSymbolIndex,
  pathConfig?: CompilerPathConfig,
  readSourceFileForBarrel?: (relPath: string) => ts.SourceFile | undefined,
): void {
  const { sf, importedPrFileByIdent, bindingTypeByVar } = bindings;
  const outFiles = new Set<string>(diag.causedByPrFiles ?? []);
  const outSymbols = new Set<string>(diag.causedBySymbols ?? []);

  const lineIndex = Math.max(0, Math.min(diag.line - 1, sf.getLineStarts().length - 1));
  const lineStart = sf.getLineStarts()[lineIndex] ?? 0;
  const lineEnd =
    lineIndex + 1 < sf.getLineStarts().length ? sf.getLineStarts()[lineIndex + 1] - 1 : sf.text.length;
  const targetOffset = Math.min(
    Math.max(lineStart, lineStart + Math.max(0, (diag.column ?? 1) - 1)),
    Math.max(lineStart, lineEnd),
  );

  const node = findDeepestNodeAtPosition(sf, targetOffset);

  const mapIdentOrFieldToPr = (ident: string): void => {
    const directPr = importedPrFileByIdent.get(ident);
    if (directPr) {
      outFiles.add(directPr);
      outSymbols.add(ident);
    }
    const boundType = bindingTypeByVar.get(ident);
    if (boundType) {
      const boundPr = importedPrFileByIdent.get(boundType);
      if (boundPr) {
        outFiles.add(boundPr);
        outSymbols.add(boundType);
      }
    }
  };

  const inspectReceiverExpr = (expr: ts.Expression): void => {
    if (ts.isIdentifier(expr)) {
      mapIdentOrFieldToPr(expr.text);
    } else if (ts.isPropertyAccessExpression(expr)) {
      if (expr.expression.kind === ts.SyntaxKind.ThisKeyword) {
        mapIdentOrFieldToPr(expr.name.text);
      } else {
        inspectReceiverExpr(expr.expression);
        mapIdentOrFieldToPr(expr.name.text);
      }
    }
  };

  const inspectCallTargetOnly = (call: ts.CallExpression | ts.NewExpression): void => {
    const callee = call.expression;
    if (ts.isPropertyAccessExpression(callee)) {
      // STRICTLY inspect the receiver expression — NEVER guess by generic member name (`memberToPrFiles`),
      // which caused false blame when an unrelated LocalMap.get() collided with PR CacheService.get()!
      inspectReceiverExpr(callee.expression);
    } else {
      inspectReceiverExpr(callee);
    }
  };

  if (node) {
    let enclosingCall: ts.CallExpression | ts.NewExpression | undefined;
    let enclosingPropAccess: ts.PropertyAccessExpression | undefined;
    let enclosingImport: ts.ImportDeclaration | ts.ExportDeclaration | undefined;
    let enclosingStmt: ts.Node | undefined;

    let cur: ts.Node | undefined = node;
    while (cur && !ts.isSourceFile(cur)) {
      if (!enclosingCall && (ts.isCallExpression(cur) || ts.isNewExpression(cur))) {
        enclosingCall = cur;
      }
      if (!enclosingPropAccess && ts.isPropertyAccessExpression(cur)) {
        enclosingPropAccess = cur;
      }
      if (!enclosingImport && (ts.isImportDeclaration(cur) || ts.isExportDeclaration(cur))) {
        enclosingImport = cur;
      }
      if (!enclosingStmt && ts.isStatement(cur)) {
        enclosingStmt = cur;
      }
      cur = cur.parent;
    }

    // 1. Call signature errors (TS2554, TS2555, TS2769):
    // Climb to the enclosing CallExpression whose argument count matches the diagnostic message
    // and inspect ONLY its callee/receiver — never fall through to blame an innocent argument!
    if (CALL_SIGNATURE_TS_CODES.has(diag.code)) {
      const targetCall =
        diag.code === 'TS2554' || diag.code === 'TS2555'
          ? findCallExpressionForArgCountDiagnostic(sf, node, targetOffset, diag.message)
          : enclosingCall;
      if (targetCall) {
        inspectCallTargetOnly(targetCall);
        if (outFiles.size > 0) {
          diag.causedByPrFiles = outFiles;
          diag.causedBySymbols = outSymbols;
        }
        return;
      }
    }

    // 2. Import member / deleted or renamed module errors (TS2305, TS2307, TS2614, TS2724):
    if (IMPORT_MEMBER_TS_CODES.has(diag.code)) {
      const missingMember = extractMissingMemberNameFromDiagnostic(diag.message);
      if (enclosingImport?.moduleSpecifier && ts.isStringLiteral(enclosingImport.moduleSpecifier)) {
        const spec = enclosingImport.moduleSpecifier.text;
        const resolved = resolveModuleSpecifierToPrFile(
          diag.filePath,
          spec,
          index.prFilePaths,
          pathConfig,
        );
        if (resolved) {
          outFiles.add(resolved);
          if (missingMember) outSymbols.add(missingMember);
          diag.causedByPrFiles = outFiles;
          if (outSymbols.size > 0) diag.causedBySymbols = outSymbols;
          return;
        }
        // Follow untouched barrel `index.ts` re-exports (`export * from './helpers'`)
        if (readSourceFileForBarrel) {
          const trials = resolveModuleSpecifierCandidates(diag.filePath, spec, pathConfig);
          const barrelRel = trials.find((t) => Boolean(readSourceFileForBarrel(t)));
          if (barrelRel) {
            const traced = traceBarrelReExportsToPrFiles(
              barrelRel,
              missingMember,
              index,
              readSourceFileForBarrel,
              pathConfig,
            );
            if (traced.files.size > 0) {
              for (const f of traced.files) outFiles.add(f);
              for (const s of traced.symbols) outSymbols.add(s);
              diag.causedByPrFiles = outFiles;
              if (outSymbols.size > 0) diag.causedBySymbols = outSymbols;
              return;
            }
          }
        }
      }
      if (diag.code === 'TS2307') {
        const modMatch = diag.message.match(/Cannot find module ['"]([^'"]+)['"]/);
        if (modMatch?.[1]) {
          const resolved = resolveModuleSpecifierToPrFile(
            diag.filePath,
            modMatch[1],
            index.prFilePaths,
            pathConfig,
          );
          if (resolved) {
            outFiles.add(resolved);
            diag.causedByPrFiles = outFiles;
            return;
          }
        }
      }
    }

    // 3. Property missing (TS2339, TS2551):
    if (PROPERTY_MISSING_TS_CODES.has(diag.code) && enclosingPropAccess) {
      inspectReceiverExpr(enclosingPropAccess.expression);
      if (outFiles.size > 0) {
        diag.causedByPrFiles = outFiles;
        diag.causedBySymbols = outSymbols;
        return;
      }
    }

    // 4. Argument type mismatch (TS2345): attribute to the call's callee/receiver FIRST
    // so an innocent constant passed as argument (e.g. order.constants.ts) is NOT blamed!
    if (diag.code === 'TS2345') {
      const argOwnerCall = findEnclosingCallContainingArgument(sf, node, targetOffset);
      if (argOwnerCall) {
        inspectCallTargetOnly(argOwnerCall);
        if (outFiles.size > 0) {
          diag.causedByPrFiles = outFiles;
          diag.causedBySymbols = outSymbols;
          return;
        }
      }
      // Only fall back to argument expression if callee is not a PR file
      const scanArg = (n: ts.Node): void => {
        if (ts.isIdentifier(n)) mapIdentOrFieldToPr(n.text);
        ts.forEachChild(n, scanArg);
      };
      scanArg(node);
      if (outFiles.size > 0) {
        diag.causedByPrFiles = outFiles;
        diag.causedBySymbols = outSymbols;
      }
      return;
    }

    // 5. General enclosing statement / expression identifier matching (never whole file!)
    const scopeRoot = enclosingCall ?? enclosingPropAccess ?? enclosingStmt ?? node;
    const scanNode = (n: ts.Node): void => {
      if (ts.isIdentifier(n)) {
        mapIdentOrFieldToPr(n.text);
      }
      ts.forEachChild(n, scanNode);
    };
    scanNode(scopeRoot);
  }

  // 6. Quoted symbol names in diagnostic message (e.g. `Property 'x' does not exist on type 'BaseApiService'`)
  const quotedRe = /['"`]([A-Za-z_$][A-Za-z0-9_$]{2,})['"`]/g;
  let qm: RegExpExecArray | null;
  while ((qm = quotedRe.exec(diag.message)) !== null) {
    const sym = qm[1];
    const prFiles = index.symbolToPrFiles.get(sym);
    if (prFiles) {
      for (const f of prFiles) outFiles.add(f);
      outSymbols.add(sym);
    }
  }

  if (outFiles.size > 0) diag.causedByPrFiles = outFiles;
  if (outSymbols.size > 0) diag.causedBySymbols = outSymbols;
}

async function readFileLinesCached(
  resolvedRoot: string,
  relPath: string,
  cache: Map<string, string[] | null>,
  gitShowCache?: Map<string, string | null>,
  gitRef?: string,
): Promise<string[] | null> {
  let lines = cache.get(relPath);
  if (lines === undefined) {
    if (gitRef && gitShowCache) {
      const fromGit = gitShowFileCachedSync(resolvedRoot, gitRef, relPath, gitShowCache);
      if (fromGit !== null) {
        lines = fromGit.split(/\r?\n/);
        cache.set(relPath, lines);
        return lines;
      }
    }
    try {
      const content = await fsPromises.readFile(path.join(resolvedRoot, relPath), 'utf8');
      lines = content.split(/\r?\n/);
    } catch {
      lines = null;
    }
    cache.set(relPath, lines);
  }
  return lines;
}

async function readLineFromFile(
  resolvedRoot: string,
  relPath: string,
  lineNumber: number,
  cache: Map<string, string[] | null>,
  gitShowCache?: Map<string, string | null>,
  gitRef?: string,
): Promise<string | undefined> {
  const lines = await readFileLinesCached(resolvedRoot, relPath, cache, gitShowCache, gitRef);
  if (!lines || lineNumber < 1 || lineNumber > lines.length) return undefined;
  const trimmed = lines[lineNumber - 1]?.trim();
  return trimmed ? trimmed.slice(0, 160) : undefined;
}

export function isCompilerTestFile(file: string): boolean {
  return /\.(spec|test)\.[cm]?[jt]sx?$/i.test(file);
}

function testSummary(testErrors: number) {
  return { testErrors, blockTestErrors: process.env.PRISM_BLOCK_TEST_ERRORS === '1' };
}

function toCompilerDiagnostic({ filePath, line, column, code, message }: ParsedDiagnostic): CompilerDiagnostic {
  return { filePath, line, column, code, message, scope: isCompilerTestFile(filePath) ? 'test' : 'application' };
}

export async function runCompilerCheck(
  repoPath: string,
  units: AngularUnit[],
  options?: RunCompilerCheckOptions,
): Promise<CompilerCheckSummary> {
  const started = performance.now();
  const {configs, skipped, unmanagedJs} = reviewConfigs(path.resolve(repoPath), units, options?.headRef);
  // Files that belong to no TypeScript project (archived evidence, scripts) are not part of any build.
  const coverage = {
    ...(unmanagedJs ? {unconfiguredJsFiles:unmanagedJs} : {}),
    ...(skipped ? {unconfiguredTsFiles:skipped} : {}),
  };
  if (!configs.length) return {...coverage,ran:false, tool:'none', durationMs:0, totalErrors:0, brokenExternalCallers:0};
  if (configs.length === 1) return {...coverage, ...await checkProject(repoPath, units, configs[0], options)};
  // Sequential programs keep memory bounded. Never expose one package's checker
  // as the shared checker for auto-fixes across the entire repository.
  const errors = new Map<string, CompilerDiagnostic>();
  let testErrors = 0;
  let missingTslib = false;
  const problems: string[] = [];
  let ran = false;
  const drift = new Set<string>();
  for (const config of configs) {
    const result = await checkProject(repoPath, units, config, {...options, onHeadProgram: undefined},
      list => {
        for (const d of list) {
          const key = JSON.stringify([d.filePath, d.line, d.column, d.code, d.message]);
          if (errors.has(key)) continue;
          const diagnostic = toCompilerDiagnostic(d);
          if (diagnostic.scope === 'test') testErrors++;
          errors.set(key, diagnostic);
        }
      });
    missingTslib ||= !!result.missingTslib;
    ran ||= result.ran;
    for (const name of result.dependencyDrift ?? []) drift.add(name);
    if (!result.ran) problems.push(config.fileName + ' ' + (result.error || 'không thể phân tích'));
  }
  const broken = new Set(units.flatMap(u => (u.blastRadius ?? []).filter(c => c.compilerBroken && !c.inPr).map(c => c.filePath)));
  return {...coverage, ran, tool: ran ? 'tsc' : 'none', durationMs: Math.round(performance.now()-started),
    missingTslib, ...testSummary(testErrors), totalErrors: errors.size, brokenExternalCallers:broken.size,
    diagnostics: [...errors.values()],
    ...(drift.size ? {dependencyDrift:[...drift]} : {}),
    ...(problems.length ? {error:problems.join(', ')} : {})};
}

async function checkProject(
  repoPath: string, units: AngularUnit[], tsconfig: {fullPath:string; fileName:string},
  options?: RunCompilerCheckOptions, collect?: (diagnostics: ParsedDiagnostic[]) => void
): Promise<CompilerCheckSummary> {
  const startMs = performance.now();
  const elapsed = () => Math.max(0, Math.round(performance.now() - startMs));

  try {
    const resolvedRoot = path.resolve(repoPath);
    const gitShowCache = new Map<string, string | null>();
    const prIndex = buildPrUnitSymbolIndex(units, resolvedRoot, gitShowCache, options?.baseRef);
    const diskMatchesPr = checkDiskMatchesPrState(
      resolvedRoot,
      units,
      options?.headRef,
      options?.isWorkingTree,
    );
    const localBin = diskMatchesPr && path.dirname(tsconfig.fullPath) === resolvedRoot
      ? findLocalCompilerBin(resolvedRoot) : null;

    let tool: 'ngc' | 'tsc' = 'tsc';
    let diagnostics: ParsedDiagnostic[] = [];
    let headProgram: ts.Program | undefined;
    let pathConfig: CompilerPathConfig | undefined;
    let headGitRef: string | undefined;
    let dependencyDrift: string[] | undefined;

    if (localBin) {
      tool = localBin.tool;
      const res = await runStrategyACli(resolvedRoot, localBin.bin, tsconfig.fileName);
      if (!res.ok) {
        return {
          ran: false,
          tool: 'none',
          durationMs: elapsed(),
          totalErrors: 0,
          brokenExternalCallers: 0,
          ...(res.error ? { error: res.error } : {}),
        };
      }
      diagnostics = res.diagnostics;
      try {
        const cfgRead = ts.readConfigFile(tsconfig.fullPath, ts.sys.readFile);
        if (!cfgRead.error && cfgRead.config) {
          const parsedCfg = ts.parseJsonConfigFileContent(cfgRead.config, ts.sys, resolvedRoot);
          pathConfig = buildPathConfigFromCompilerOptions(resolvedRoot, parsedCfg.options);
        }
      } catch {
        // optional pathConfig
      }
    } else {
      // Strategy B in-process with Virtual FS Overlay:
      // Always overlays PR `f.newContent` (and removes deleted / old renamed paths) so reviewing a branch
      // while disk is checked out to `main` NEVER returns false-green `0 errors`!
      tool = 'tsc';
      const headOverlay = buildHeadVirtualOverlay(
        resolvedRoot,
        units,
        gitShowCache,
        options?.headRef,
        options?.isWorkingTree,
      );
      headGitRef = headOverlay.gitRef;
      const res = runStrategyBInProcess(
        resolvedRoot,
        tsconfig.fullPath,
        prIndex,
        headOverlay,
        gitShowCache,
      );
      if (!res.ok) {
        return {
          ran: false,
          tool: 'none',
          durationMs: elapsed(),
          totalErrors: 0,
          brokenExternalCallers: 0,
          ...(res.error ? { error: res.error } : {}),
        };
      }
      diagnostics = res.diagnostics;
      headProgram = res.program;
      if (headProgram) options?.onHeadProgram?.(headProgram);
      pathConfig = res.pathConfig;
      dependencyDrift = res.dependencyDrift;
    }

    // A dependency-free review checkout cannot resolve helpers even when declared.
    let missingTslib = false;
    if (headProgram && diagnostics.some(d => d.code === 'TS2354')) {
      const host = headProgram as ts.Program & { prismReadFile?: (file: string) => string | undefined };
      const dir = path.dirname(tsconfig.fullPath);
      try {
        const manifest = JSON.parse(host.prismReadFile?.(path.join(dir, 'package.json')) ?? '{}');
        let installed = false;
        for (let current = dir; ; current = path.dirname(current)) {
          installed ||= fs.existsSync(path.join(current, 'node_modules'));
          if (current === resolvedRoot || !current.startsWith(resolvedRoot + path.sep)) break;
        }
        if (!installed && (manifest.dependencies?.tslib || manifest.devDependencies?.tslib)) {
          diagnostics = diagnostics.filter(d => {
            if (d.code !== 'TS2354' || !d.message.includes("'tslib'")) return true;
            missingTslib = true;
            return false;
          });
        }
      } catch {
        // Keep the diagnostic if the project's dependency declaration cannot be verified.
      }
    }

    // Filter out pre-existing diagnostics that already existed in `base` before this PR's changes
    // so untouched errors on `main` are NEVER blamed as `compilerBroken: true` on PR units!
    if (diagnostics.length > 0) {
      diagnostics = filterPreExistingBaseDiagnostics(
        resolvedRoot,
        tsconfig.fullPath,
        diagnostics,
        units,
        gitShowCache,
        options?.baseRef,
        options?.headRef,
        diskMatchesPr,
        headProgram,
        list => options?.onComparedDiagnostics?.(list, headProgram),
      );
    }

    collect?.(diagnostics);
    // Group diagnostics by normalized relative POSIX path and sort by priority then line
    const diagnosticsByFile = new Map<string, ParsedDiagnostic[]>();
    for (const diag of diagnostics) {
      let list = diagnosticsByFile.get(diag.filePath);
      if (!list) {
        list = [];
        diagnosticsByFile.set(diag.filePath, list);
      }
      list.push(diag);
    }
    for (const list of diagnosticsByFile.values()) {
      list.sort((a, b) => diagnosticPriority(a.code) - diagnosticPriority(b.code) || a.line - b.line);
    }

    const fileLinesCache = new Map<string, string[] | null>();
    const externalBindingsCache = new Map<string, ParsedExternalFileBindings | null>();
    const barrelSfCache = new Map<string, ts.SourceFile | null>();
    const brokenExternalFiles = new Set<string>();

    const readSourceFileForBarrel = (relPath: string): ts.SourceFile | undefined => {
      const cached = barrelSfCache.get(relPath);
      if (cached !== undefined) return cached ?? undefined;
      let text: string | null = null;
      if (headGitRef) {
        text = gitShowFileCachedSync(resolvedRoot, headGitRef, relPath, gitShowCache);
      }
      if (text === null) {
        const abs = path.resolve(resolvedRoot, relPath);
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          try {
            text = fs.readFileSync(abs, 'utf8');
          } catch {
            text = null;
          }
        }
      }
      if (text === null) {
        barrelSfCache.set(relPath, null);
        return undefined;
      }
      try {
        const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true);
        barrelSfCache.set(relPath, sf);
        return sf;
      } catch {
        barrelSfCache.set(relPath, null);
        return undefined;
      }
    };

    const ensureAstAttributionForFile = async (
      normPath: string,
      fileDiags: ParsedDiagnostic[],
    ): Promise<void> => {
      const needsFallback = fileDiags.some(
        (d) => !d.attributedByTypeChecker && (!d.causedByPrFiles || d.causedByPrFiles.size === 0),
      );
      if (!needsFallback) return;

      let bindings = externalBindingsCache.get(normPath);
      if (bindings === undefined) {
        const lines = await readFileLinesCached(
          resolvedRoot,
          normPath,
          fileLinesCache,
          gitShowCache,
          headGitRef,
        );
        if (lines) {
          try {
            bindings = parseExternalFileBindings(normPath, lines.join('\n'), prIndex, pathConfig);
          } catch {
            bindings = null;
          }
        } else {
          bindings = null;
        }
        externalBindingsCache.set(normPath, bindings);
      }
      if (!bindings) return;

      for (const diag of fileDiags) {
        if (!diag.attributedByTypeChecker && (!diag.causedByPrFiles || diag.causedByPrFiles.size === 0)) {
          attributeCliDiagnosticWithAst(diag, bindings, prIndex, pathConfig, readSourceFileForBarrel);
        }
      }
    };

    // Ensure attribution for all external (non-PR) files that have compiler diagnostics
    const externalDiagFiles: Array<[string, ParsedDiagnostic[]]> = [];
    for (const [normPath, fileDiags] of diagnosticsByFile.entries()) {
      if (prIndex.prFilePaths.has(normPath)) continue;
      await ensureAstAttributionForFile(normPath, fileDiags);
      externalDiagFiles.push([normPath, fileDiags]);
    }

    // Match diagnostics to EVERY PR unit (including `riskTier === 'low'` and pure-rename units,
    // and appending external callers that weren't already in unit.blastRadius due to cap or `import *`)
    for (const unit of units) {
      const unitFiles = prIndex.unitOwnFiles.get(unit.id) ?? new Set<string>();
      const unitSymbols = prIndex.unitExportedSymbols.get(unit.id) ?? new Set<string>();
      if (unitFiles.size === 0) continue;

      if (!unit.blastRadius) {
        unit.blastRadius = [];
      }

      const existingCallerByFile = new Map<string, BlastRadiusCaller>();
      for (const caller of unit.blastRadius) {
        if (!caller.inPr) {
          existingCallerByFile.set(caller.filePath.replace(/\\/g, '/').replace(/^\.\//, ''), caller);
        }
      }

      let unitMutated = false;

      for (const [normPath, fileDiags] of externalDiagFiles) {
        const existingCaller = existingCallerByFile.get(normPath);

        const matchingDiags = fileDiags.filter((diag) => {
          if (diag.causedByPrFiles && diag.causedByPrFiles.size > 0) {
            for (const prFile of diag.causedByPrFiles) {
              if (unitFiles.has(prFile)) return true;
            }
            return false;
          }
          if (diag.causedBySymbols && diag.causedBySymbols.size > 0) {
            for (const sym of diag.causedBySymbols) {
              if (unitSymbols.has(sym)) return true;
            }
            return false;
          }
          if (
            existingCaller?.symbol &&
            (!diag.attributedByTypeChecker || IMPORT_MEMBER_TS_CODES.has(diag.code)) &&
            new RegExp(`['"\`]${escapeRegExp(existingCaller.symbol)}['"\`]`).test(diag.message)
          ) {
            return true;
          }
          return false;
        });

        if (matchingDiags.length === 0) continue;

        const best = matchingDiags[0];
        const refreshedSnippet =
          (await readLineFromFile(
            resolvedRoot,
            normPath,
            best.line,
            fileLinesCache,
            gitShowCache,
            headGitRef,
          )) ?? '';

        const testError = isCompilerTestFile(normPath);
        if (existingCaller) {
          existingCaller.compilerTestError = testError;
          existingCaller.compilerBroken = !testError;
          existingCaller.compilerCode = best.code;
          existingCaller.compilerMessage = best.message;
          existingCaller.line = best.line;
          if (refreshedSnippet) {
            existingCaller.snippet = refreshedSnippet;
          }
        } else {
          const matchedSym =
            (best.causedBySymbols
              ? Array.from(best.causedBySymbols).find((s) => unitSymbols.has(s))
              : undefined) ??
            Array.from(unitSymbols)[0] ??
            unit.name;
          const newCaller: BlastRadiusCaller = {
            filePath: normPath,
            line: best.line,
            symbol: matchedSym,
            snippet: refreshedSnippet,
            inPr: false,
            compilerBroken: !testError,
            compilerTestError: testError,
            compilerCode: best.code,
            compilerMessage: best.message,
          };
          unit.blastRadius.push(newCaller);
          existingCallerByFile.set(normPath, newCaller);
        }

        if (!testError) brokenExternalFiles.add(normPath);
        unitMutated = true;
      }

      if (unitMutated) {
        unit.blastRadius = sortBlastRadiusCallers(unit.blastRadius);
      }
    }

    return {
      ran: true,
      tool,
      durationMs: elapsed(),
      missingTslib,
      ...testSummary(diagnostics.filter(d => isCompilerTestFile(d.filePath)).length),
      totalErrors: diagnostics.length,
      diagnostics: diagnostics.map(toCompilerDiagnostic),
      brokenExternalCallers: brokenExternalFiles.size,
      ...(dependencyDrift?.length ? { dependencyDrift } : {}),
    };
  } catch (err: unknown) {
    return {
      ran: false,
      tool: 'none',
      durationMs: elapsed(),
      totalErrors: 0,
      brokenExternalCallers: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

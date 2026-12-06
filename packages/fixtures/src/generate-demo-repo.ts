import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface EnsureDemoRepoOptions {
  force?: boolean;
  targetDir?: string;
}

export interface DemoRepoResult {
  repoPath: string;
  baseRef: string;
  headRef: string;
  fileCount: number;
}

const BASE_BRANCH = 'main';
const HEAD_BRANCH = 'feature/mega-checkout-and-crm';
const FIXTURE_VERSION = 'v4-triple-wow-archify-testsprite-autify';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function getDefaultTargetDir(): string {
  const envDir = process.env.PRISM_DEMO_REPO_DIR?.trim();
  if (envDir) return path.resolve(envDir);
  // Never write demo fixtures inside a read-only macOS .app bundle (breaks code signature / fails EROFS)
  if (__dirname.includes('.app/Contents/Resources') || __dirname.includes('fixtures-pkg')) {
    return path.join(os.homedir(), '.prismreview', 'demo-angular-repo');
  }
  return path.resolve(__dirname, '../demo-angular-repo');
}

function runGit(cwd: string, args: string[], extraEnv?: Record<string, string>): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ...extraEnv,
    },
  }).trim();
}

function writeRepoFile(repoRoot: string, relPath: string, content: string): void {
  const absPath = path.join(repoRoot, relPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, content, 'utf8');
}

function toPascalCase(kebab: string): string {
  return kebab
    .split('-')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

function hasValidDemoRepo(repoPath: string): boolean {
  if (!fs.existsSync(path.join(repoPath, '.git'))) {
    return false;
  }
  if (!fs.existsSync(path.join(repoPath, 'tsconfig.json'))) {
    return false;
  }
  const versionPath = path.join(repoPath, '.git', 'prism-fixture-version');
  try {
    if (!fs.existsSync(versionPath) || fs.readFileSync(versionPath, 'utf8').trim() !== FIXTURE_VERSION) {
      return false;
    }
    runGit(repoPath, ['rev-parse', '--verify', `refs/heads/${BASE_BRANCH}`]);
    runGit(repoPath, ['rev-parse', '--verify', `refs/heads/${HEAD_BRANCH}`]);
    return true;
  } catch {
    return false;
  }
}

function countChangedFiles(repoPath: string): number {
  const out = runGit(repoPath, ['diff', '--name-only', `${BASE_BRANCH}...${HEAD_BRANCH}`]);
  if (!out) return 0;
  return out.split('\n').filter(Boolean).length;
}

// ----------------------------------------------------------------------------
// Baseline Angular 19 Enterprise Component Generator (Golden Pattern)
// ----------------------------------------------------------------------------

function buildCleanComponentTriplet(
  repoRoot: string,
  feature: string,
  kebabName: string,
  endpoint: string,
  title: string,
): void {
  const className = `${toPascalCase(kebabName)}Component`;
  const selector = `app-${kebabName}`;
  const baseDir = `src/app/features/${feature}/components/${kebabName}`;

  const ts = `import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { BaseApiService } from '../../../../core/services/base-api.service';
import { ORDER_STATUS } from '../../../../shared/constants/order.constants';
import { CurrencyVndPipe } from '../../../../shared/pipes/currency-vnd.pipe';
import { formatDateVi } from '../../../../shared/utils/date.util';

export interface ${toPascalCase(kebabName)}Row {
  id: string;
  label: string;
  amountVnd: number;
  status: string;
  updatedAt: string;
}

@Component({
  selector: '${selector}',
  standalone: true,
  imports: [CurrencyVndPipe],
  templateUrl: './${kebabName}.component.html',
  styleUrl: './${kebabName}.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ${className} {
  private readonly api = inject(BaseApiService);
  private readonly destroyRef = inject(DestroyRef);

  readonly heading = input<string>('${title}');
  readonly loading = signal<boolean>(false);
  readonly items = signal<${toPascalCase(kebabName)}Row[]>([]);
  readonly totalVnd = computed(() =>
    this.items().reduce((acc, row) => acc + row.amountVnd, 0),
  );
  readonly paidCount = computed(
    () => this.items().filter((row) => row.status === ORDER_STATUS.PAID).length,
  );

  refresh(): void {
    this.loading.set(true);
    this.api
      .get<${toPascalCase(kebabName)}Row[]>('${endpoint}')
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (rows) => {
          this.items.set(rows);
          this.loading.set(false);
        },
        error: () => {
          this.loading.set(false);
        },
      });
  }

  formatUpdated(iso: string): string {
    return formatDateVi(iso);
  }
}
`;

  const html = `<section class="${kebabName} surface-card">
  <header class="${kebabName}__header">
    <h2>{{ heading() }}</h2>
    <span class="badge-paid">{{ paidCount() }} paid</span>
  </header>

  @if (loading()) {
    <div class="skeleton-row">Loading ${title}...</div>
  } @else {
    <ul class="${kebabName}__list">
      @for (item of items(); track item.id) {
        <li class="${kebabName}__item">
          <span class="label">{{ item.label }}</span>
          <span class="amount">{{ item.amountVnd | currencyVnd }}</span>
        </li>
      } @empty {
        <li class="empty-state">No records available</li>
      }
    </ul>
    <footer class="${kebabName}__footer">
      <span>Total</span>
      <strong>{{ totalVnd() | currencyVnd }}</strong>
    </footer>
  }
</section>
`;

  const scss = `.${kebabName} {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4);
  background: var(--surface-card);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);

  &__header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    color: var(--text-primary);
  }

  &__list {
    display: grid;
    gap: var(--space-2);
    list-style: none;
    margin: 0;
    padding: 0;
  }

  &__item {
    display: flex;
    justify-content: space-between;
    color: var(--text-secondary);
  }

  &__footer {
    display: flex;
    justify-content: space-between;
    border-top: 1px solid var(--border-subtle);
    padding-top: var(--space-2);
    color: var(--text-primary);
  }
}
`;

  writeRepoFile(repoRoot, `${baseDir}/${kebabName}.component.ts`, ts);
  writeRepoFile(repoRoot, `${baseDir}/${kebabName}.component.html`, html);
  writeRepoFile(repoRoot, `${baseDir}/${kebabName}.component.scss`, scss);
}

// ----------------------------------------------------------------------------
// Baseline (main branch) Setup
// ----------------------------------------------------------------------------

function populateMainBranch(repoRoot: string): void {
  writeRepoFile(
    repoRoot,
    '.gitignore',
    `node_modules/\ndist/\n.angular/\ncoverage/\n`,
  );

  writeRepoFile(
    repoRoot,
    'README.md',
    `# Acme Commerce & CRM Enterprise Portal (Angular 19)

Synthetic enterprise Angular 19 repository used by PrismReview to benchmark:
- Noise compression (OpenAPI codegen, lockfiles, snapshots, formatting-only, renames)
- Repo DNA duplicate constant & helper detection
- Multi-session AI consistency drift (inject vs constructor, signals vs BehaviorSubject, @if/@for vs *ngIf/*ngFor)
- Deterministic Angular AST checks (OnPush, RxJS leaks, nested subscribe, XSS innerHTML, direct HttpClient)
- Cross-feature boundary & Blast Radius detection
`,
  );

  writeRepoFile(
    repoRoot,
    'CLAUDE.md',
    `# Acme Commerce & CRM — Engineering Guidelines

## Angular & TypeScript Rules
- Always inject \`BaseApiService\` instead of calling \`HttpClient\` directly inside feature components.
- Never store authentication tokens or secrets using \`localStorage.setItem\`; use HttpOnly cookies or \`TokenStorageService\`.
- Must declare \`changeDetection: ChangeDetectionStrategy.OnPush\` on every standalone Angular component.
- Never write to Angular signals via \`.set()\` or \`.update()\` inside \`effect()\`; prefer \`computed()\` for derived state.
- Always use \`takeUntilDestroyed(this.destroyRef)\` when subscribing to Observables inside components.
`,
  );

  writeRepoFile(
    repoRoot,
    'REVIEW.md',
    `# Pull Request Review Standards

## Mandatory Review Checklist
- Always reuse shared constants from \`src/app/shared/constants/\` instead of redefining duplicate lookup objects inside feature folders.
- Never leave unused orphan exports or circular runtime imports between feature services.
- Avoid calling calculation methods directly inside Angular HTML templates; prefer Pure Pipes or \`computed()\` signals.
- Must protect every \`admin/*\` route with both \`authGuard\` and \`adminGuard\` in route definitions.
`,
  );

  writeRepoFile(
    repoRoot,
    'package.json',
    JSON.stringify(
      {
        name: '@acme/commerce-crm-web',
        version: '2.14.0',
        private: true,
        scripts: {
          start: 'ng serve',
          build: 'ng build',
          test: 'ng test --watch=false',
          lint: 'ng lint',
        },
        dependencies: {
          '@angular/common': '^19.2.0',
          '@angular/core': '^19.2.0',
          '@angular/forms': '^19.2.0',
          '@angular/platform-browser': '^19.2.0',
          '@angular/router': '^19.2.0',
          rxjs: '^7.8.1',
          tslib: '^2.8.1',
          'zone.js': '^0.15.0',
        },
        devDependencies: {
          '@angular/cli': '^19.2.0',
          '@angular/compiler-cli': '^19.2.0',
          typescript: '~5.8.0',
        },
      },
      null,
      2,
    ) + '\n',
  );

  writeRepoFile(
    repoRoot,
    'package-lock.json',
    JSON.stringify(
      {
        name: '@acme/commerce-crm-web',
        version: '2.14.0',
        lockfileVersion: 3,
        requires: true,
        packages: {
          '': {
            name: '@acme/commerce-crm-web',
            version: '2.14.0',
            dependencies: {
              '@angular/common': '^19.2.0',
              '@angular/core': '^19.2.0',
              '@angular/router': '^19.2.0',
              rxjs: '^7.8.1',
            },
          },
          'node_modules/@angular/core': {
            version: '19.2.0',
            resolved: 'https://registry.npmjs.org/@angular/core/-/core-19.2.0.tgz',
            integrity: 'sha512-baselineCoreHash0000000000000000000000000000000001==',
          },
          'node_modules/rxjs': {
            version: '7.8.1',
            resolved: 'https://registry.npmjs.org/rxjs/-/rxjs-7.8.1.tgz',
            integrity: 'sha512-baselineRxjsHash0000000000000000000000000000000001==',
          },
        },
      },
      null,
      2,
    ) + '\n',
  );

  writeRepoFile(
    repoRoot,
    'angular.json',
    JSON.stringify(
      {
        $schema: './node_modules/@angular/cli/lib/config/schema.json',
        version: 1,
        newProjectRoot: 'projects',
        projects: {
          'commerce-crm-web': {
            projectType: 'application',
            root: '',
            sourceRoot: 'src',
            prefix: 'app',
            schematics: {
              '@schematics/angular:component': {
                style: 'scss',
                changeDetection: 'OnPush',
                standalone: true,
              },
            },
          },
        },
      },
      null,
      2,
    ) + '\n',
  );

  writeRepoFile(
    repoRoot,
    'tsconfig.json',
    JSON.stringify(
      {
        compileOnSave: false,
        compilerOptions: {
          strict: false,
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          experimentalDecorators: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ['src/**/*.ts'],
        exclude: ['node_modules', 'dist'],
      },
      null,
      2,
    ) + '\n',
  );

  // ---- Shared Constants ----
  writeRepoFile(
    repoRoot,
    'src/app/shared/constants/order.constants.ts',
    `export const ORDER_STATUS = {
  DRAFT: 'DRAFT',
  PENDING_PAYMENT: 'PENDING_PAYMENT',
  PAID: 'PAID',
  PROCESSING: 'PROCESSING',
  SHIPPING: 'SHIPPING',
  DELIVERED: 'DELIVERED',
  CANCELLED: 'CANCELLED',
  REFUNDED: 'REFUNDED',
} as const;

export type OrderStatus = (typeof ORDER_STATUS)[keyof typeof ORDER_STATUS];

export const PAYMENT_METHODS = {
  BANK_TRANSFER: 'BANK_TRANSFER',
  VNPAY_QR: 'VNPAY_QR',
  MOMO_WALLET: 'MOMO_WALLET',
  CREDIT_CARD: 'CREDIT_CARD',
  COD: 'COD',
} as const;

export type PaymentMethod = (typeof PAYMENT_METHODS)[keyof typeof PAYMENT_METHODS];

export const SHIPPING_TIERS = {
  STANDARD: { code: 'STD', label: 'Standard 3-Day', feeVnd: 25000, etaDays: 3 },
  EXPRESS: { code: 'EXP', label: 'Express Next-Day', feeVnd: 45000, etaDays: 1 },
  SAME_DAY: { code: 'SMD', label: 'Same-Day Urban', feeVnd: 75000, etaDays: 0 },
} as const;
`,
  );

  writeRepoFile(
    repoRoot,
    'src/app/shared/constants/user-role.constants.ts',
    `export const USER_ROLES = {
  SUPER_ADMIN: 'SUPER_ADMIN',
  ORG_ADMIN: 'ORG_ADMIN',
  SALES_MANAGER: 'SALES_MANAGER',
  CRM_AGENT: 'CRM_AGENT',
  SUPPORT_STAFF: 'SUPPORT_STAFF',
  VIEWER: 'VIEWER',
} as const;

export type UserRole = (typeof USER_ROLES)[keyof typeof USER_ROLES];

export const PERMISSION_CODES = {
  ORDER_READ: 'order:read',
  ORDER_WRITE: 'order:write',
  CRM_EXPORT: 'crm:export',
  BILLING_REFUND: 'billing:refund',
  ADMIN_SETTINGS: 'admin:settings',
} as const;
`,
  );

  writeRepoFile(
    repoRoot,
    'src/app/shared/constants/api-status.constants.ts',
    `export const HTTP_ERROR_CODES = {
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  SERVER_ERROR: 500,
} as const;

export const PAGINATION_DEFAULTS = {
  PAGE: 1,
  PAGE_SIZE: 25,
  MAX_PAGE_SIZE: 100,
} as const;
`,
  );

  // ---- Shared Utils ----
  writeRepoFile(
    repoRoot,
    'src/app/shared/utils/currency.util.ts',
    `export function formatCurrencyVnd(amount: number): string {
  if (!Number.isFinite(amount)) {
    return '0 ₫';
  }
  return new Intl.NumberFormat('vi-VN', {
    style: 'currency',
    currency: 'VND',
    maximumFractionDigits: 0,
  }).format(amount);
}

export function calculateDiscountedPrice(
  subtotal: number,
  discountPercent: number,
  maxCapVnd?: number,
): number {
  const clamped = Math.max(0, Math.min(100, discountPercent));
  const rawDiscount = Math.round((subtotal * clamped) / 100);
  const applied = maxCapVnd !== undefined ? Math.min(rawDiscount, maxCapVnd) : rawDiscount;
  return Math.max(0, subtotal - applied);
}

export function parseVndString(raw: string): number {
  const digits = raw.replace(/[^0-9-]/g, '');
  const parsed = Number.parseInt(digits, 10);
  return Number.isNaN(parsed) ? 0 : parsed;
}
`,
  );

  writeRepoFile(
    repoRoot,
    'src/app/shared/utils/date.util.ts',
    `export function formatDateVi(input: string | Date): string {
  const date = typeof input === 'string' ? new Date(input) : input;
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return new Intl.DateTimeFormat('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(date);
}

export function isExpiredDate(isoDate: string): boolean {
  const ts = Date.parse(isoDate);
  if (Number.isNaN(ts)) {
    return true;
  }
  return ts < Date.now();
}

export function diffDays(from: string | Date, to: string | Date): number {
  const start = typeof from === 'string' ? Date.parse(from) : from.getTime();
  const end = typeof to === 'string' ? Date.parse(to) : to.getTime();
  return Math.floor((end - start) / (1000 * 60 * 60 * 24));
}
`,
  );

  // ---- Shared Pipe ----
  writeRepoFile(
    repoRoot,
    'src/app/shared/pipes/currency-vnd.pipe.ts',
    `import { Pipe, PipeTransform } from '@angular/core';
import { formatCurrencyVnd } from '../utils/currency.util';

@Pipe({
  name: 'currencyVnd',
  standalone: true,
  pure: true,
})
export class CurrencyVndPipe implements PipeTransform {
  transform(value: number | null | undefined): string {
    if (value === null || value === undefined) {
      return '0 ₫';
    }
    return formatCurrencyVnd(value);
  }
}
`,
  );

  // ---- Shared Models ----
  writeRepoFile(
    repoRoot,
    'src/app/shared/models/order.model.ts',
    `import { OrderStatus, PaymentMethod } from '../constants/order.constants';

export interface OrderItem {
  id: string;
  sku: string;
  name: string;
  quantity: number;
  unitPriceVnd: number;
}

export interface OrderSummary {
  id: string;
  code: string;
  customerId: string;
  status: OrderStatus;
  paymentMethod: PaymentMethod;
  totalVnd: number;
  createdAt: string;
  items: OrderItem[];
}

export interface OrderFilter {
  status?: OrderStatus;
  search?: string;
  fromDate?: string;
  toDate?: string;
}
`,
  );

  writeRepoFile(
    repoRoot,
    'src/app/shared/models/customer.model.ts',
    `import { UserRole } from '../constants/user-role.constants';

export type CustomerSegment = 'ENTERPRISE' | 'MID_MARKET' | 'SMB' | 'TRIAL';

export interface CustomerProfile {
  id: string;
  fullName: string;
  email: string;
  phone: string;
  companyName: string;
  segment: CustomerSegment;
  ownerRole: UserRole;
  lifetimeValueVnd: number;
  bioHtml?: string;
  createdAt: string;
}

export interface CustomerNote {
  id: string;
  customerId: string;
  authorId: string;
  rawHtml: string;
  createdAt: string;
}
`,
  );

  writeRepoFile(
    repoRoot,
    'src/app/shared/models/pagination.model.ts',
    `export interface PagedRequest {
  page: number;
  pageSize: number;
  sortBy?: string;
  sortDir?: 'asc' | 'desc';
}

export interface PagedResponse<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
}
`,
  );

  // ---- Core Services & Guards ----
  writeRepoFile(
    repoRoot,
    'src/app/core/services/base-api.service.ts',
    `import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { PAGINATION_DEFAULTS } from '../../shared/constants/api-status.constants';
import { PagedResponse } from '../../shared/models/pagination.model';

@Injectable({ providedIn: 'root' })
export class BaseApiService {
  private readonly http = inject(HttpClient);
  private readonly apiRoot = '/api/v1';

  private buildQueryParams(params?: Record<string, string | number>): HttpParams {
    let httpParams = new HttpParams();
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        httpParams = httpParams.set(key, String(value));
      }
    }
    return httpParams;
  }

  get<T>(endpoint: string, params?: Record<string, string | number>): Observable<T> {
    const httpParams = this.buildQueryParams(params);
    return this.http.get<T>(\`\${this.apiRoot}\${endpoint}\`, { params: httpParams });
  }

  getPaged<T>(
    endpoint: string,
    page: number = PAGINATION_DEFAULTS.PAGE,
    pageSize: number = PAGINATION_DEFAULTS.PAGE_SIZE,
    filters?: Record<string, string>,
  ): Observable<PagedResponse<T>> {
    let httpParams = new HttpParams()
      .set('page', String(page))
      .set('pageSize', String(pageSize));
    if (filters) {
      for (const [key, value] of Object.entries(filters)) {
        httpParams = httpParams.set(key, value);
      }
    }
    return this.http.get<PagedResponse<T>>(\`\${this.apiRoot}\${endpoint}\`, {
      params: httpParams,
    });
  }

  post<T>(endpoint: string, payload: unknown): Observable<T> {
    return this.http.post<T>(\`\${this.apiRoot}\${endpoint}\`, payload);
  }

  put<T>(endpoint: string, payload: unknown): Observable<T> {
    return this.http.put<T>(\`\${this.apiRoot}\${endpoint}\`, payload);
  }

  delete<T>(endpoint: string): Observable<T> {
    return this.http.delete<T>(\`\${this.apiRoot}\${endpoint}\`);
  }
}
`,
  );

  writeRepoFile(
    repoRoot,
    'src/app/core/guards/auth.guard.ts',
    `import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';

export const authGuard: CanActivateFn = () => {
  const router = inject(Router);
  const hasSessionCookie = document.cookie.includes('acme_session=');
  return hasSessionCookie ? true : router.createUrlTree(['/login']);
};
`,
  );

  writeRepoFile(
    repoRoot,
    'src/app/core/guards/admin.guard.ts',
    `import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { USER_ROLES } from '../../shared/constants/user-role.constants';

export const adminGuard: CanActivateFn = (route) => {
  const router = inject(Router);
  const role = route.data?.['currentUserRole'] as string | undefined;
  const allowed = role === USER_ROLES.SUPER_ADMIN || role === USER_ROLES.ORG_ADMIN;
  return allowed ? true : router.createUrlTree(['/forbidden']);
};
`,
  );

  // ---- i18n ----
  writeRepoFile(
    repoRoot,
    'src/assets/i18n/vi.json',
    JSON.stringify(
      {
        common: {
          save: 'Lưu thay đổi',
          cancel: 'Huỷ',
          loading: 'Đang tải...',
          empty: 'Không có dữ liệu',
        },
        dashboard: {
          title: 'Tổng quan kinh doanh',
          revenue: 'Doanh thu hôm nay',
        },
      },
      null,
      2,
    ) + '\n',
  );

  writeRepoFile(
    repoRoot,
    'src/assets/i18n/en.json',
    JSON.stringify(
      {
        common: {
          save: 'Save changes',
          cancel: 'Cancel',
          loading: 'Loading...',
          empty: 'No data available',
        },
        dashboard: {
          title: 'Business Overview',
          revenue: 'Today Revenue',
        },
      },
      null,
      2,
    ) + '\n',
  );

  // ---- 3 SVG icons (to be pure-renamed in feature branch) ----
  writeRepoFile(
    repoRoot,
    'src/assets/icons/legacy-cart.svg',
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="9" cy="21" r="1"/><circle cx="20" cy="21" r="1"/><path d="M1 1h4l2.68 13.39a2 2 0 0 0 2 1.61h9.72a2 2 0 0 0 2-1.61L23 6H6"/></svg>\n`,
  );
  writeRepoFile(
    repoRoot,
    'src/assets/icons/legacy-crm.svg',
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/></svg>\n`,
  );
  writeRepoFile(
    repoRoot,
    'src/assets/icons/legacy-invoice.svg',
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16l3-2 3 2 3-2 3 2 3-2V8z"/><line x1="8" y1="9" x2="16" y2="9"/><line x1="8" y1="13" x2="16" y2="13"/></svg>\n`,
  );

  // ---- 20 Clean Baseline Components across dashboard, inventory, settings ----
  const baselineComponents: Array<[string, string, string, string]> = [
    // dashboard (7)
    ['dashboard', 'revenue-kpi-card', '/dashboard/revenue', 'Revenue KPI Card'],
    ['dashboard', 'order-volume-chart', '/dashboard/orders', 'Order Volume Chart'],
    ['dashboard', 'top-products-list', '/dashboard/top-products', 'Top Products'],
    ['dashboard', 'pending-alerts-panel', '/dashboard/alerts', 'Pending Alerts'],
    ['dashboard', 'channel-breakdown', '/dashboard/channels', 'Channel Breakdown'],
    ['dashboard', 'fulfillment-sla', '/dashboard/sla', 'Fulfillment SLA'],
    ['dashboard', 'recent-activity-feed', '/dashboard/activity', 'Recent Activity'],
    // inventory (7)
    ['inventory', 'stock-level-table', '/inventory/levels', 'Stock Levels'],
    ['inventory', 'warehouse-selector', '/inventory/warehouses', 'Warehouse Selector'],
    ['inventory', 'sku-detail-drawer', '/inventory/sku', 'SKU Detail Drawer'],
    ['inventory', 'reorder-threshold-badge', '/inventory/thresholds', 'Reorder Thresholds'],
    ['inventory', 'batch-expiry-list', '/inventory/expiry', 'Batch Expiry'],
    ['inventory', 'supplier-summary', '/inventory/suppliers', 'Supplier Summary'],
    ['inventory', 'stock-movement-log', '/inventory/movements', 'Stock Movements'],
    // settings (6)
    ['settings', 'org-profile-form', '/settings/org', 'Organization Profile'],
    ['settings', 'team-members-list', '/settings/team', 'Team Members'],
    ['settings', 'api-keys-manager', '/settings/api-keys', 'API Keys'],
    ['settings', 'webhook-endpoints', '/settings/webhooks', 'Webhook Endpoints'],
    ['settings', 'billing-plan-card', '/settings/billing', 'Billing Plan'],
    ['settings', 'notification-preferences', '/settings/notifications', 'Notifications'],
  ];

  for (const [feature, name, endpoint, title] of baselineComponents) {
    buildCleanComponentTriplet(repoRoot, feature, name, endpoint, title);
  }

  // ---- 4 Untouched External Caller Files (Blast Radius Targets!) ----
  writeRepoFile(
    repoRoot,
    'src/app/features/dashboard/services/dashboard-orders.service.ts',
    `import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { BaseApiService } from '../../../core/services/base-api.service';
import { ORDER_STATUS } from '../../../shared/constants/order.constants';
import { OrderSummary } from '../../../shared/models/order.model';
import { PagedResponse } from '../../../shared/models/pagination.model';

@Injectable({ providedIn: 'root' })
export class DashboardOrdersService {
  private readonly api = inject(BaseApiService);

  loadActiveOrders(page = 1): Observable<PagedResponse<OrderSummary>> {
    return this.api.getPaged<OrderSummary>('/orders', page, 25, {
      status: ORDER_STATUS.PAID,
    });
  }

  loadInTransitOrders(): Observable<PagedResponse<OrderSummary>> {
    return this.api.getPaged<OrderSummary>('/orders', 1, 50, {
      status: ORDER_STATUS.SHIPPING,
    });
  }
}
`,
  );

  writeRepoFile(
    repoRoot,
    'src/app/features/dashboard/services/dashboard-metrics.service.ts',
    `import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { BaseApiService } from '../../../core/services/base-api.service';
import { ORDER_STATUS } from '../../../shared/constants/order.constants';
import { PagedResponse } from '../../../shared/models/pagination.model';

export interface DailyMetricRow {
  date: string;
  ordersCount: number;
  revenueVnd: number;
}

@Injectable({ providedIn: 'root' })
export class DashboardMetricsService {
  private readonly api = inject(BaseApiService);

  fetchDeliveredSummary(): Observable<PagedResponse<DailyMetricRow>> {
    return this.api.getPaged<DailyMetricRow>('/dashboard/daily-metrics', 1, 30, {
      status: ORDER_STATUS.DELIVERED,
    });
  }
}
`,
  );

  writeRepoFile(
    repoRoot,
    'src/app/features/reports/services/revenue-report.service.ts',
    `import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { BaseApiService } from '../../../core/services/base-api.service';
import { ORDER_STATUS } from '../../../shared/constants/order.constants';
import { OrderSummary } from '../../../shared/models/order.model';
import { PagedResponse } from '../../../shared/models/pagination.model';
import { formatCurrencyVnd } from '../../../shared/utils/currency.util';

@Injectable({ providedIn: 'root' })
export class RevenueReportService {
  private readonly api = inject(BaseApiService);

  loadRefundedOrders(page: number): Observable<PagedResponse<OrderSummary>> {
    return this.api.getPaged<OrderSummary>('/reports/revenue', page, 100, {
      status: ORDER_STATUS.REFUNDED,
    });
  }

  formatReportTotal(totalVnd: number): string {
    return formatCurrencyVnd(totalVnd);
  }
}
`,
  );

  writeRepoFile(
    repoRoot,
    'src/app/features/reports/services/fulfillment-report.service.ts',
    `import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { BaseApiService } from '../../../core/services/base-api.service';
import { ORDER_STATUS } from '../../../shared/constants/order.constants';
import { PagedResponse } from '../../../shared/models/pagination.model';

export interface FulfillmentAuditRow {
  orderId: string;
  warehouseCode: string;
  delayHours: number;
}

@Injectable({ providedIn: 'root' })
export class FulfillmentReportService {
  private readonly api = inject(BaseApiService);

  loadCancelledFulfillments(): Observable<PagedResponse<FulfillmentAuditRow>> {
    return this.api.getPaged<FulfillmentAuditRow>('/reports/fulfillment', 1, 25, {
      status: ORDER_STATUS.CANCELLED,
    });
  }
}
`,
  );

  // ---- Existing Checkout Shell baseline + E2E spec (for Autify Self-Healing Showcase) ----
  buildCleanComponentTriplet(repoRoot, 'checkout', 'checkout-shell', '/checkout/session', 'Checkout');
  writeRepoFile(
    repoRoot,
    'src/app/features/checkout/components/checkout-shell/checkout-shell.component.html',
    `<section class="checkout-shell surface-card">
  <header class="checkout-shell__header">
    <h2>{{ heading() }}</h2>
    <span class="badge-paid">{{ paidCount() }} paid</span>
  </header>

  @if (loading()) {
    <div class="skeleton-row">Loading Checkout Shell...</div>
  } @else {
    <ul class="checkout-shell__list">
      @for (item of items(); track item.id) {
        <li class="checkout-shell__item">
          <span class="label">{{ item.label }}</span>
          <span class="amount">{{ item.amountVnd | currencyVnd }}</span>
        </li>
      } @empty {
        <li class="empty-state">No records available</li>
      }
    </ul>
    <div class="checkout-shell__coupon">
      <input type="text" name="couponCode" placeholder="Enter promo code" />
      <button type="button" class="btn-coupon" data-testid="coupon-apply-btn">Apply Coupon</button>
    </div>
    <footer class="checkout-shell__footer">
      <span>Total</span>
      <strong>{{ totalVnd() | currencyVnd }}</strong>
      <button type="button" class="btn-submit" data-testid="checkout-submit-btn">Submit Order</button>
    </footer>
  }
</section>
`,
  );

  writeRepoFile(
    repoRoot,
    'e2e/checkout.e2e.spec.ts',
    `import { describe, expect, it } from 'vitest';

interface PlaywrightPage {
  goto(url: string): Promise<void>;
  getByTestId(id: string): { click(): Promise<void> };
  locator(selector: string): { click(): Promise<void> };
}

describe.skip('Checkout Flow E2E', () => {
  it('applies promo coupon and submits checkout order', async () => {
    const page = {} as PlaywrightPage;
    await page.goto('/checkout');
    await page.locator('[data-testid="coupon-apply-btn"]').click();
    await page.getByTestId('checkout-submit-btn').click();
    expect(page).toBeDefined();
  });
});
`,
  );
}

// ----------------------------------------------------------------------------
// Feature Branch — Commit 1: Noise (~48 files) + Session 1 Clean Checkout (30 files)
// ----------------------------------------------------------------------------

function applySession1AndNoise(repoRoot: string): void {
  // 1A. 32 Auto-generated OpenAPI DTO files (Noise: generated)
  for (let i = 1; i <= 32; i++) {
    const num = String(i).padStart(2, '0');
    writeRepoFile(
      repoRoot,
      `src/app/generated/api/dto-${num}.generated.ts`,
      `/* eslint-disable */
/* tslint:disable */
// @generated by openapi-typescript-codegen v0.29.0 — DO NOT EDIT MANUALLY.
// Source schema: commerce-crm-openapi-v2.15.yaml

export interface GeneratedApiRecord${num}Dto {
  readonly id: string;
  readonly correlationId: string;
  readonly entityCode: string;
  readonly payloadVersion: number;
  readonly amountMinorUnits: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface GeneratedApiBatch${num}Response {
  readonly data: ReadonlyArray<GeneratedApiRecord${num}Dto>;
  readonly nextCursor: string | null;
  readonly requestId: string;
}
`,
    );
  }

  // 1B. package-lock.json diff (Noise: lockfile)
  writeRepoFile(
    repoRoot,
    'package-lock.json',
    JSON.stringify(
      {
        name: '@acme/commerce-crm-web',
        version: '2.15.0',
        lockfileVersion: 3,
        requires: true,
        packages: {
          '': {
            name: '@acme/commerce-crm-web',
            version: '2.15.0',
            dependencies: {
              '@angular/common': '^19.2.2',
              '@angular/core': '^19.2.2',
              '@angular/router': '^19.2.2',
              rxjs: '^7.8.2',
            },
          },
          'node_modules/@angular/core': {
            version: '19.2.2',
            resolved: 'https://registry.npmjs.org/@angular/core/-/core-19.2.2.tgz',
            integrity: 'sha512-updatedCoreHash0000000000000000000000000000000002==',
          },
          'node_modules/rxjs': {
            version: '7.8.2',
            resolved: 'https://registry.npmjs.org/rxjs/-/rxjs-7.8.2.tgz',
            integrity: 'sha512-updatedRxjsHash0000000000000000000000000000000002==',
          },
        },
      },
      null,
      2,
    ) + '\n',
  );

  // 1C. 8 .spec.ts.snap Snapshot files (Noise: snapshot)
  const snapshotFiles = [
    'src/app/features/checkout/components/cart-summary/cart-summary.component.spec.ts.snap',
    'src/app/features/checkout/components/payment-selector/payment-selector.component.spec.ts.snap',
    'src/app/features/checkout/components/shipping-tier-picker/shipping-tier-picker.component.spec.ts.snap',
    'src/app/features/checkout/components/coupon-input/coupon-input.component.spec.ts.snap',
    'src/app/features/crm/components/customer-table/customer-table.component.spec.ts.snap',
    'src/app/features/crm/components/lead-pipeline/lead-pipeline.component.spec.ts.snap',
    'src/app/features/crm/components/crm-role-badge/crm-role-badge.component.spec.ts.snap',
    'src/app/features/crm/components/deal-activity-log/deal-activity-log.component.spec.ts.snap',
  ];
  for (const snapPath of snapshotFiles) {
    const baseName = path.basename(snapPath, '.spec.ts.snap');
    writeRepoFile(
      repoRoot,
      snapPath,
      `// Vitest Snapshot v1, https://vitest.dev/guide/snapshot.html

exports[\`${toPascalCase(baseName)} > should render initial state 1\`] = \`
<section class="${baseName}">
  <header><h2>${toPascalCase(baseName)}</h2></header>
  <div class="content">Snapshot baseline</div>
</section>
\`;
`,
    );
  }

  // 1D. 4 pure formatting-only whitespace changes in untouched dashboard components (Noise: format-only)
  const formatOnlyFiles = [
    'src/app/features/dashboard/components/revenue-kpi-card/revenue-kpi-card.component.ts',
    'src/app/features/dashboard/components/order-volume-chart/order-volume-chart.component.ts',
    'src/app/features/dashboard/components/top-products-list/top-products-list.component.ts',
    'src/app/features/dashboard/components/pending-alerts-panel/pending-alerts-panel.component.ts',
  ];
  for (const rel of formatOnlyFiles) {
    const abs = path.join(repoRoot, rel);
    const original = fs.readFileSync(abs, 'utf8');
    // Only adjust indentation/blank lines — zero semantic or token changes
    const reformatted = original
      .replace(/\n  refresh\(\): void \{/, '\n\n  refresh(): void {')
      .replace(/\n  formatUpdated\(/, '\n\n  formatUpdated(');
    fs.writeFileSync(abs, reformatted, 'utf8');
  }

  // 1E. 3 pure-renamed SVG assets (Noise: pure-rename / asset)
  runGit(repoRoot, ['mv', 'src/assets/icons/legacy-cart.svg', 'src/assets/icons/checkout-cart.svg']);
  runGit(repoRoot, ['mv', 'src/assets/icons/legacy-crm.svg', 'src/assets/icons/crm-contacts.svg']);
  runGit(repoRoot, [
    'mv',
    'src/assets/icons/legacy-invoice.svg',
    'src/assets/icons/billing-invoice.svg',
  ]);

  // 1F. Session 1 — 10 Clean Modern Angular 19 Checkout Component Triplets (30 files)
  const cleanCheckoutComponents: Array<[string, string, string]> = [
    ['checkout-shell', '/checkout/session', 'Checkout Shell'],
    ['cart-summary', '/checkout/cart', 'Cart Summary'],
    ['cart-line-item', '/checkout/cart/items', 'Cart Line Item'],
    ['payment-selector', '/checkout/payment-methods', 'Payment Method Selector'],
    ['shipping-tier-picker', '/checkout/shipping-tiers', 'Shipping Tier Picker'],
    ['coupon-input', '/checkout/coupons', 'Promo Coupon Input'],
    ['billing-address-form', '/checkout/addresses', 'Billing Address'],
    ['order-review-panel', '/checkout/review', 'Order Review Panel'],
    ['payment-qr-modal', '/checkout/vnpay-qr', 'VNPay QR Payment'],
    ['order-confirmation-banner', '/checkout/confirmation', 'Order Confirmation'],
  ];

  for (const [name, endpoint, title] of cleanCheckoutComponents) {
    buildCleanComponentTriplet(repoRoot, 'checkout', name, endpoint, title);
  }

  // Upgrade checkout-shell template & stylesheet: rename data-testid selectors while leaving e2e/checkout.e2e.spec.ts untouched
  writeRepoFile(
    repoRoot,
    'src/app/features/checkout/components/checkout-shell/checkout-shell.component.html',
    `<section class="checkout-shell surface-card">
  <header class="checkout-shell__header">
    <h2>{{ heading() }}</h2>
    <span class="badge-paid">{{ paidCount() }} paid</span>
  </header>

  @if (loading()) {
    <div class="skeleton-row">Loading Checkout Shell...</div>
  } @else {
    <ul class="checkout-shell__list">
      @for (item of items(); track item.id) {
        <li class="checkout-shell__item">
          <span class="label">{{ item.label }}</span>
          <span class="amount">{{ item.amountVnd | currencyVnd }}</span>
        </li>
      } @empty {
        <li class="empty-state">No records available</li>
      }
    </ul>
    <div class="checkout-shell__coupon">
      <input type="text" name="couponCode" placeholder="Enter promo code" />
      <button type="button" class="btn-coupon" data-testid="promo-code-apply-btn">Apply Promo Code</button>
    </div>
    <footer class="checkout-shell__footer">
      <span>Total</span>
      <strong>{{ totalVnd() | currencyVnd }}</strong>
      <button type="button" class="btn-submit" data-testid="checkout-confirm-order-btn">Confirm Order</button>
    </footer>
  }
</section>
`,
  );

  writeRepoFile(
    repoRoot,
    'src/app/features/checkout/components/checkout-shell/checkout-shell.component.scss',
    `.checkout-shell {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4);
  background: var(--surface-card);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);

  &__header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    color: var(--text-primary);
  }

  &__list {
    display: grid;
    gap: var(--space-2);
    list-style: none;
    margin: 0;
    padding: 0;
  }

  &__item {
    display: flex;
    justify-content: space-between;
    color: var(--text-secondary);
  }

  &__coupon {
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }

  &__footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    border-top: 1px solid var(--border-subtle);
    padding-top: var(--space-2);
    color: var(--text-primary);
  }
}
`,
  );
}

// ----------------------------------------------------------------------------
// Feature Branch — Commit 2: Session 2 Inconsistent AI CRM Components (24 files)
// ----------------------------------------------------------------------------

function buildMessyCrmComponentTriplet(
  repoRoot: string,
  kebabName: string,
  apiPath: string,
  opts: {
    hasNestedSubscribe?: boolean;
    hasInnerHtmlXss?: boolean;
    hasTsIgnore?: boolean;
    hasEffectSignalWrite?: boolean;
  },
): void {
  const className = `${toPascalCase(kebabName)}Component`;
  const selector = `app-${kebabName}`;
  const baseDir = `src/app/features/crm/components/${kebabName}`;

  const nestedBlock = opts.hasNestedSubscribe
    ? `    this.http.get<any>('/api/v1${apiPath}').subscribe((list: any) => {
      this.records$.next(list);
      console.log('DEBUG CRM loaded ${kebabName}:', list);
      if (list && list.length > 0) {
        this.http.get<any>('/api/v1${apiPath}/' + list[0].id + '/details').subscribe((detail: any) => {
          this.selectedDetail = detail as any;
          console.log('DEBUG nested detail:', detail);
        });
      }
    });`
    : `    this.http.get<any>('/api/v1${apiPath}').subscribe((res: any) => {
      this.records$.next(res?.items ?? res ?? []);
      console.log('DEBUG CRM ${kebabName}:', res);
    });`;

  const tsIgnoreLine = opts.hasTsIgnore
    ? `    // @ts-ignore quick hotfix for legacy crm payload shape\n`
    : '';

  const coreImports = opts.hasEffectSignalWrite
    ? `import { Component, OnInit, effect, signal } from '@angular/core';`
    : `import { Component, OnInit } from '@angular/core';`;

  const totalCountDecl = opts.hasEffectSignalWrite
    ? `  totalCount = signal<number>(0);`
    : `  totalCount = 0;`;

  const totalCountUpdate = opts.hasEffectSignalWrite
    ? `      effect(() => { this.totalCount.set(rows.length); });`
    : `      this.totalCount = rows.length;`;

  const ts = `import { CommonModule } from '@angular/common';
import { HttpClient } from '@angular/common/http';
${coreImports}
import { Router } from '@angular/router';
import { BehaviorSubject } from 'rxjs';

@Component({
  selector: '${selector}',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './${kebabName}.component.html',
  styleUrl: './${kebabName}.component.scss',
})
export class ${className} implements OnInit {
  records$ = new BehaviorSubject<any[]>([]);
  selectedDetail: any = null;
  searchTerm: any = '';
${totalCountDecl}

  constructor(
    private http: HttpClient,
    private router: Router,
  ) {}

  ngOnInit(): void {
    this.records$.subscribe((rows) => {
${totalCountUpdate}
    });
${nestedBlock}
  }

  calculateCustomerTotal(item: any): string {
${tsIgnoreLine}    const base = Number((item as any)?.lifetimeValueVnd ?? 0);
    const bonus = Number((item as any)?.pendingDealVnd ?? 0);
    return (base + bonus).toLocaleString('vi-VN') + ' ₫';
  }

  openRecord(item: any): void {
    this.router.navigate(['/crm/detail', item.id]);
  }
}
`;

  const xssSnippet = opts.hasInnerHtmlXss
    ? `      <div class="customer-bio" [innerHTML]="customer.bioHtml"></div>\n`
    : '';

  const html = `<div class="${kebabName}-panel">
  <div class="${kebabName}-header" *ngIf="(records$ | async) as items">
    <h3>${toPascalCase(kebabName)} ({{ items.length }})</h3>
    <div class="crm-row" *ngFor="let customer of items" (click)="openRecord(customer)">
      <span class="crm-name">{{ customer.fullName || customer.title }}</span>
      <span class="crm-total">{{ calculateCustomerTotal(customer) }}</span>
${xssSnippet}    </div>
  </div>
</div>
`;

  const scss = `.${kebabName}-panel {
  background: #1e293b;
  color: #f8fafc;
  border: 1px solid #334155;
  border-radius: 10px;
  padding: 16px;

  .${kebabName}-header {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .crm-row {
    display: flex;
    justify-content: space-between;
    padding: 8px 12px;
    background: #0f172a;
    border-left: 3px solid #ff3b30;
    cursor: pointer;
  }

  .crm-total {
    color: #0ea5e9;
    font-weight: 600;
  }
}
`;

  writeRepoFile(repoRoot, `${baseDir}/${kebabName}.component.ts`, ts);
  writeRepoFile(repoRoot, `${baseDir}/${kebabName}.component.html`, html);
  writeRepoFile(repoRoot, `${baseDir}/${kebabName}.component.scss`, scss);
}

function applySession2MessyCrm(repoRoot: string): void {
  const messyComponents: Array<{
    name: string;
    apiPath: string;
    hasNestedSubscribe?: boolean;
    hasInnerHtmlXss?: boolean;
    hasTsIgnore?: boolean;
    hasEffectSignalWrite?: boolean;
  }> = [
    {
      name: 'customer-table',
      apiPath: '/crm/customers',
      hasNestedSubscribe: true,
      hasTsIgnore: true,
      hasEffectSignalWrite: true,
    },
    { name: 'customer-detail-card', apiPath: '/crm/customers/detail', hasInnerHtmlXss: true },
    {
      name: 'lead-pipeline',
      apiPath: '/crm/leads',
      hasNestedSubscribe: true,
      hasEffectSignalWrite: true,
    },
    { name: 'deal-activity-log', apiPath: '/crm/deals/activities', hasInnerHtmlXss: true, hasTsIgnore: true },
    { name: 'crm-role-badge', apiPath: '/crm/roles' },
    { name: 'campaign-metrics', apiPath: '/crm/campaigns' },
    { name: 'ticket-escalation-modal', apiPath: '/crm/tickets', hasNestedSubscribe: true },
    { name: 'account-owner-assigner', apiPath: '/crm/owners', hasTsIgnore: true },
  ];

  for (const cfg of messyComponents) {
    buildMessyCrmComponentTriplet(repoRoot, cfg.name, cfg.apiPath, cfg);
  }
}

// ----------------------------------------------------------------------------
// Feature Branch — Commit 3: Session 3 Duplicates, Structure, Cross-Feature, Blast Radius, Auth
// ----------------------------------------------------------------------------

function applySession3ArchitectureAndRisks(repoRoot: string): void {
  // 3.1 Duplicate constant file scattered inside checkout component folder
  // Triggers BOTH dna-duplicate-constant AND struct-scattered-constants!
  writeRepoFile(
    repoRoot,
    'src/app/features/checkout/components/checkout-summary/checkout-status.const.ts',
    `// AI Session 3 reinvented ORDER_STATUS & PAYMENT_METHODS locally instead of importing shared/constants/order.constants.ts
export const CHECKOUT_ORDER_STATES = {
  DRAFT: 'DRAFT',
  PENDING_PAYMENT: 'PENDING_PAYMENT',
  PAID: 'PAID',
  PROCESSING: 'PROCESSING',
  SHIPPING: 'SHIPPING',
  DELIVERED: 'DELIVERED',
  CANCELLED: 'CANCELLED',
  REFUNDED: 'REFUNDED',
} as const;

export const CHECKOUT_PAYMENT_TYPES = {
  BANK_TRANSFER: 'BANK_TRANSFER',
  VNPAY_QR: 'VNPAY_QR',
  MOMO_WALLET: 'MOMO_WALLET',
  CREDIT_CARD: 'CREDIT_CARD',
  COD: 'COD',
} as const;
`,
  );

  // 3.2 Duplicate USER_ROLES constant scattered inside crm-role-badge folder
  writeRepoFile(
    repoRoot,
    'src/app/features/crm/components/crm-role-badge/role-list.const.ts',
    `// Duplicates USER_ROLES from shared/constants/user-role.constants.ts
export const CRM_ASSIGNABLE_ROLES = {
  SUPER_ADMIN: 'SUPER_ADMIN',
  ORG_ADMIN: 'ORG_ADMIN',
  SALES_MANAGER: 'SALES_MANAGER',
  CRM_AGENT: 'CRM_AGENT',
  SUPPORT_STAFF: 'SUPPORT_STAFF',
  VIEWER: 'VIEWER',
} as const;
`,
  );

  // 3.3 Duplicate HTTP_ERROR_CODES constant scattered inside lead-pipeline folder
  writeRepoFile(
    repoRoot,
    'src/app/features/crm/components/lead-pipeline/pipeline-http-codes.const.ts',
    `// Duplicates HTTP_ERROR_CODES from shared/constants/api-status.constants.ts
export const PIPELINE_API_ERRORS = {
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  SERVER_ERROR: 500,
} as const;
`,
  );

  // 3.4 Reinvented currency helper duplicating shared/utils/currency.util.ts
  writeRepoFile(
    repoRoot,
    'src/app/features/checkout/utils/money-helper.ts',
    `// Reinvented helpers that already exist in src/app/shared/utils/currency.util.ts
export function formatVndCurrency(amount: number): string {
  if (!Number.isFinite(amount)) {
    return '0 ₫';
  }
  return new Intl.NumberFormat('vi-VN', {
    style: 'currency',
    currency: 'VND',
    maximumFractionDigits: 0,
  }).format(amount);
}

export function calcDiscountPrice(
  subtotal: number,
  discountPercent: number,
  maxCapVnd?: number,
): number {
  const clamped = Math.max(0, Math.min(100, discountPercent));
  const rawDiscount = Math.round((subtotal * clamped) / 100);
  const applied = maxCapVnd !== undefined ? Math.min(rawDiscount, maxCapVnd) : rawDiscount;
  return Math.max(0, subtotal - applied);
}
`,
  );

  // 3.5 Reinvented date helper duplicating shared/utils/date.util.ts
  writeRepoFile(
    repoRoot,
    'src/app/features/crm/utils/date-formatter.util.ts',
    `// Reinvented helpers that already exist in src/app/shared/utils/date.util.ts
export function formatVietnameseDate(input: string | Date): string {
  const date = typeof input === 'string' ? new Date(input) : input;
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return new Intl.DateTimeFormat('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(date);
}

export function checkIsExpired(isoDate: string): boolean {
  const ts = Date.parse(isoDate);
  return Number.isNaN(ts) ? true : ts < Date.now();
}
`,
  );

  // 3.5b Newly added helper file with a genuine orphan export (Triggers hygiene-unused-export!)
  writeRepoFile(
    repoRoot,
    'src/app/core/utils/crm-score.helper.ts',
    `// Orphan export left behind after AI refactoring — never imported anywhere in the repo
export function legacyUnusedCrmScore(raw: number): number {
  return raw * 2;
}
`,
  );

  // 3.6 Model file misplaced inside components/ instead of models/
  writeRepoFile(
    repoRoot,
    'src/app/features/crm/components/crm-table/crm-customer.model.ts',
    `export interface CrmCustomerRow {
  id: string;
  fullName: string;
  companyName: string;
  email: string;
  tier: 'VIP' | 'STANDARD' | 'CHURN_RISK';
  annualContractVnd: number;
}
`,
  );

  // 3.7 Another model file misplaced inside components/
  writeRepoFile(
    repoRoot,
    'src/app/features/checkout/components/cart-summary/cart-item.model.ts',
    `export interface CartLineDraft {
  sku: string;
  title: string;
  quantity: number;
  unitPriceVnd: number;
  discountPercent: number;
}
`,
  );

  // 3.8 Cross-feature import violation (crm importing internal checkout component & const)
  writeRepoFile(
    repoRoot,
    'src/app/features/crm/components/customer-table/crm-checkout-bridge.service.ts',
    `import { Injectable } from '@angular/core';
import { CHECKOUT_ORDER_STATES } from '../../../checkout/components/checkout-summary/checkout-status.const';
import { CartSummaryComponent } from '../../../checkout/components/cart-summary/cart-summary.component';

@Injectable({ providedIn: 'root' })
export class CrmCheckoutBridgeService {
  readonly defaultState = CHECKOUT_ORDER_STATES.PENDING_PAYMENT;
  readonly linkedWidget = CartSummaryComponent;

  canReopenOrder(status: string): boolean {
    return status === CHECKOUT_ORDER_STATES.DRAFT || status === CHECKOUT_ORDER_STATES.CANCELLED;
  }
}
`,
  );

  // 3.9 Security issue: localStorage auth_token + cross-feature import + direct HttpClient + circular dep with CrmExportService
  writeRepoFile(
    repoRoot,
    'src/app/features/crm/services/crm-sync.service.ts',
    `import { HttpClient } from '@angular/common/http';
import { Injectable } from '@angular/core';
import { formatVndCurrency } from '../../checkout/utils/money-helper';
import { CrmExportService } from './crm-export.service';

@Injectable({ providedIn: 'root' })
export class CrmSyncService {
  constructor(
    private http: HttpClient,
    private exportService: CrmExportService,
  ) {}

  saveSessionCredentials(token: string, refreshToken: string): void {
    localStorage.setItem('auth_token', token);
    localStorage.setItem('crm_refresh_token', refreshToken);
  }

  syncCustomerLedger(customerId: string): void {
    const authToken = localStorage.getItem('auth_token');
    this.http
      .post<any>(
        '/api/v1/crm/sync',
        { customerId },
        { headers: { Authorization: \`Bearer \${authToken}\` } },
      )
      .subscribe((res: any) => {
        console.log('Synced ledger:', formatVndCurrency(res?.balanceVnd ?? 0));
        if (res?.autoExport) {
          this.exportService.exportCartSnapshot([]);
        }
      });
  }
}
`,
  );

  // 3.10 Second CRM service with cross-feature model import + unsubscribed subscribe + circular dep with CrmSyncService
  writeRepoFile(
    repoRoot,
    'src/app/features/crm/services/crm-export.service.ts',
    `import { HttpClient } from '@angular/common/http';
import { Injectable } from '@angular/core';
import { CartLineDraft } from '../../checkout/components/cart-summary/cart-item.model';
import { CrmSyncService } from './crm-sync.service';

@Injectable({ providedIn: 'root' })
export class CrmExportService {
  constructor(
    private http: HttpClient,
    private syncService: CrmSyncService,
  ) {}

  exportCartSnapshot(items: CartLineDraft[]): void {
    this.http.post<any>('/api/v1/crm/export-csv', { items }).subscribe((resp: any) => {
      console.log('Export job created:', resp);
      if (resp?.customerId) {
        this.syncService.syncCustomerLedger(resp.customerId);
      }
    });
  }
}
`,
  );

  // 3.11 CRM routes — MISSING adminGuard on sensitive admin routes!
  writeRepoFile(
    repoRoot,
    'src/app/features/crm/crm.routes.ts',
    `import { Routes } from '@angular/router';
import { authGuard } from '../../core/guards/auth.guard';
import { CustomerTableComponent } from './components/customer-table/customer-table.component';
import { LeadPipelineComponent } from './components/lead-pipeline/lead-pipeline.component';
import { TicketEscalationModalComponent } from './components/ticket-escalation-modal/ticket-escalation-modal.component';

export const CRM_ROUTES: Routes = [
  {
    path: '',
    canActivate: [authGuard],
    component: CustomerTableComponent,
  },
  {
    path: 'leads',
    canActivate: [authGuard],
    component: LeadPipelineComponent,
  },
  {
    // SECURITY BUG: Admin destructive route missing adminGuard!
    path: 'admin/bulk-delete',
    component: TicketEscalationModalComponent,
  },
  {
    // SECURITY BUG: Admin billing override route missing authGuard & adminGuard!
    path: 'admin/billing-overrides',
    component: CustomerTableComponent,
  },
];
`,
  );

  // 3.12 Clean Checkout routes (contrast with CRM routes)
  writeRepoFile(
    repoRoot,
    'src/app/features/checkout/checkout.routes.ts',
    `import { Routes } from '@angular/router';
import { authGuard } from '../../core/guards/auth.guard';
import { CheckoutShellComponent } from './components/checkout-shell/checkout-shell.component';
import { OrderConfirmationBannerComponent } from './components/order-confirmation-banner/order-confirmation-banner.component';

export const CHECKOUT_ROUTES: Routes = [
  {
    path: '',
    canActivate: [authGuard],
    component: CheckoutShellComponent,
  },
  {
    path: 'confirmation/:orderId',
    canActivate: [authGuard],
    component: OrderConfirmationBannerComponent,
  },
];
`,
  );

  // 3.13 Clean Checkout Facade Service
  writeRepoFile(
    repoRoot,
    'src/app/features/checkout/services/checkout-facade.service.ts',
    `import { Injectable, computed, inject, signal } from '@angular/core';
import { BaseApiService } from '../../../core/services/base-api.service';
import { ORDER_STATUS, PAYMENT_METHODS } from '../../../shared/constants/order.constants';
import { OrderSummary } from '../../../shared/models/order.model';
import { calculateDiscountedPrice } from '../../../shared/utils/currency.util';
import { CheckoutDraft } from '../models/checkout.model';

@Injectable({ providedIn: 'root' })
export class CheckoutFacadeService {
  private readonly api = inject(BaseApiService);

  readonly draft = signal<CheckoutDraft>({
    customerId: '',
    paymentMethod: PAYMENT_METHODS.VNPAY_QR,
    subtotalVnd: 0,
    discountPercent: 0,
    shippingFeeVnd: 25000,
  });

  readonly grandTotalVnd = computed(() => {
    const current = this.draft();
    const discounted = calculateDiscountedPrice(current.subtotalVnd, current.discountPercent);
    return discounted + current.shippingFeeVnd;
  });

  submitOrder() {
    return this.api.post<OrderSummary>('/checkout/orders', {
      ...this.draft(),
      status: ORDER_STATUS.PENDING_PAYMENT,
    });
  }
}
`,
  );

  // 3.14 Clean Coupon Validation Service
  writeRepoFile(
    repoRoot,
    'src/app/features/checkout/services/coupon-validation.service.ts',
    `import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { BaseApiService } from '../../../core/services/base-api.service';

export interface CouponValidationResult {
  code: string;
  valid: boolean;
  discountPercent: number;
  maxCapVnd: number;
}

@Injectable({ providedIn: 'root' })
export class CouponValidationService {
  private readonly api = inject(BaseApiService);

  validateCode(code: string, subtotalVnd: number): Observable<CouponValidationResult> {
    return this.api.post<CouponValidationResult>('/checkout/coupons/validate', {
      code: code.trim().toUpperCase(),
      subtotalVnd,
    });
  }
}
`,
  );

  // 3.15 Clean Checkout Model (proper models/ location)
  writeRepoFile(
    repoRoot,
    'src/app/features/checkout/models/checkout.model.ts',
    `import { PaymentMethod } from '../../../shared/constants/order.constants';

export interface CheckoutDraft {
  customerId: string;
  paymentMethod: PaymentMethod;
  subtotalVnd: number;
  discountPercent: number;
  shippingFeeVnd: number;
  couponCode?: string;
}
`,
  );

  // 3.16 Clean CRM Deal Model (proper models/ location)
  writeRepoFile(
    repoRoot,
    'src/app/features/crm/models/crm-deal.model.ts',
    `export type DealStage = 'DISCOVERY' | 'PROPOSAL' | 'NEGOTIATION' | 'CLOSED_WON' | 'CLOSED_LOST';

export interface CrmDeal {
  id: string;
  customerId: string;
  title: string;
  stage: DealStage;
  valueVnd: number;
  expectedCloseDate: string;
}
`,
  );

  // 3.17 MODIFIED BaseApiService — BREAKING SIGNATURE CHANGE on getPaged (Blast Radius) + Relocated buildQueryParams (Semantic Diff movedBlocks!)
  writeRepoFile(
    repoRoot,
    'src/app/core/services/base-api.service.ts',
    `import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { PAGINATION_DEFAULTS } from '../../shared/constants/api-status.constants';
import { PagedResponse } from '../../shared/models/pagination.model';

export interface PagedQueryOptions {
  page?: number;
  pageSize?: number;
  cursor?: string;
  filters?: Record<string, string>;
}

@Injectable({ providedIn: 'root' })
export class BaseApiService {
  private readonly http = inject(HttpClient);
  private readonly apiRoot = '/api/v1';

  get<T>(endpoint: string, params?: Record<string, string | number>): Observable<T> {
    const httpParams = this.buildQueryParams(params);
    return this.http.get<T>(\`\${this.apiRoot}\${endpoint}\`, { params: httpParams });
  }

  // BREAKING CHANGE: Changed positional (page, pageSize, filters) -> options object!
  // Untouched callers in features/dashboard/ and features/reports/ still pass positional args!
  getPaged<T>(endpoint: string, options: PagedQueryOptions = {}): Observable<PagedResponse<T>> {
    let httpParams = new HttpParams()
      .set('page', String(options.page ?? PAGINATION_DEFAULTS.PAGE))
      .set('pageSize', String(options.pageSize ?? PAGINATION_DEFAULTS.PAGE_SIZE));
    if (options.cursor) {
      httpParams = httpParams.set('cursor', options.cursor);
    }
    if (options.filters) {
      for (const [key, value] of Object.entries(options.filters)) {
        httpParams = httpParams.set(key, value);
      }
    }
    return this.http.get<PagedResponse<T>>(\`\${this.apiRoot}\${endpoint}\`, {
      params: httpParams,
    });
  }

  post<T>(endpoint: string, payload: unknown): Observable<T> {
    return this.http.post<T>(\`\${this.apiRoot}\${endpoint}\`, payload);
  }

  put<T>(endpoint: string, payload: unknown): Observable<T> {
    return this.http.put<T>(\`\${this.apiRoot}\${endpoint}\`, payload);
  }

  delete<T>(endpoint: string): Observable<T> {
    return this.http.delete<T>(\`\${this.apiRoot}\${endpoint}\`);
  }

  private buildQueryParams(params?: Record<string, string | number>): HttpParams {
    let httpParams = new HttpParams();
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        httpParams = httpParams.set(key, String(value));
      }
    }
    return httpParams;
  }
}
`,
  );

  // 3.18 MODIFIED shared/constants/order.constants.ts (also triggers Blast Radius for ORDER_STATUS callers)
  writeRepoFile(
    repoRoot,
    'src/app/shared/constants/order.constants.ts',
    `export const ORDER_STATUS = {
  DRAFT: 'DRAFT',
  PENDING_PAYMENT: 'PENDING_PAYMENT',
  PAID: 'PAID',
  PROCESSING: 'PROCESSING',
  SHIPPING: 'SHIPPING',
  DELIVERED: 'DELIVERED',
  CANCELLED: 'CANCELLED',
  PARTIALLY_REFUNDED: 'PARTIALLY_REFUNDED',
  REFUNDED: 'REFUNDED',
} as const;

export type OrderStatus = (typeof ORDER_STATUS)[keyof typeof ORDER_STATUS];

export const PAYMENT_METHODS = {
  BANK_TRANSFER: 'BANK_TRANSFER',
  VNPAY_QR: 'VNPAY_QR',
  MOMO_WALLET: 'MOMO_WALLET',
  CREDIT_CARD: 'CREDIT_CARD',
  COD: 'COD',
} as const;

export type PaymentMethod = (typeof PAYMENT_METHODS)[keyof typeof PAYMENT_METHODS];

export const SHIPPING_TIERS = {
  STANDARD: { code: 'STD', label: 'Standard 3-Day', feeVnd: 25000, etaDays: 3 },
  EXPRESS: { code: 'EXP', label: 'Express Next-Day', feeVnd: 45000, etaDays: 1 },
  SAME_DAY: { code: 'SMD', label: 'Same-Day Urban', feeVnd: 75000, etaDays: 0 },
} as const;
`,
  );

  // 3.19-3.20 MODIFIED i18n vi.json & en.json
  writeRepoFile(
    repoRoot,
    'src/assets/i18n/vi.json',
    JSON.stringify(
      {
        common: {
          save: 'Lưu thay đổi',
          cancel: 'Huỷ',
          loading: 'Đang tải...',
          empty: 'Không có dữ liệu',
        },
        dashboard: {
          title: 'Tổng quan kinh doanh',
          revenue: 'Doanh thu hôm nay',
        },
        checkout: {
          title: 'Thanh toán đơn hàng',
          applyCoupon: 'Áp dụng mã giảm giá',
          payNow: 'Thanh toán ngay',
        },
        crm: {
          customers: 'Danh sách khách hàng',
          pipeline: 'Phễu bán hàng',
          bulkDeleteWarning: 'Thao tác xoá hàng loạt không thể hoàn tác',
        },
      },
      null,
      2,
    ) + '\n',
  );

  writeRepoFile(
    repoRoot,
    'src/assets/i18n/en.json',
    JSON.stringify(
      {
        common: {
          save: 'Save changes',
          cancel: 'Cancel',
          loading: 'Loading...',
          empty: 'No data available',
        },
        dashboard: {
          title: 'Business Overview',
          revenue: 'Today Revenue',
        },
        checkout: {
          title: 'Order Checkout',
          applyCoupon: 'Apply promo code',
        },
        crm: {
          customers: 'Customer Directory',
          pipeline: 'Sales Pipeline',
        },
      },
      null,
      2,
    ) + '\n',
  );

  // 3.21-3.23 checkout-summary component triplet using duplicated const & reinvented helper
  writeRepoFile(
    repoRoot,
    'src/app/features/checkout/components/checkout-summary/checkout-summary.component.ts',
    `import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { calcDiscountPrice, formatVndCurrency } from '../../utils/money-helper';
import { CHECKOUT_ORDER_STATES, CHECKOUT_PAYMENT_TYPES } from './checkout-status.const';

@Component({
  selector: 'app-checkout-summary',
  standalone: true,
  templateUrl: './checkout-summary.component.html',
  styleUrl: './checkout-summary.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CheckoutSummaryComponent {
  readonly subtotalVnd = input<number>(0);
  readonly discountPercent = input<number>(0);
  readonly status = input<string>(CHECKOUT_ORDER_STATES.PENDING_PAYMENT);
  readonly defaultPayment = CHECKOUT_PAYMENT_TYPES.VNPAY_QR;

  readonly formattedTotal = computed(() =>
    formatVndCurrency(calcDiscountPrice(this.subtotalVnd(), this.discountPercent())),
  );
}
`,
  );
  writeRepoFile(
    repoRoot,
    'src/app/features/checkout/components/checkout-summary/checkout-summary.component.html',
    `<aside class="checkout-summary">
  <h3>Checkout Summary</h3>
  <p class="status">Status: {{ status() }}</p>
  <p class="payment">Method: {{ defaultPayment }}</p>
  <strong class="total">{{ formattedTotal() }}</strong>
</aside>
`,
  );
  writeRepoFile(
    repoRoot,
    'src/app/features/checkout/components/checkout-summary/checkout-summary.component.scss',
    `.checkout-summary {
  padding: var(--space-4);
  background: var(--surface-card);
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
}
`,
  );

  // 3.24-3.26 crm-table component triplet referencing the misplaced crm-customer.model.ts
  writeRepoFile(
    repoRoot,
    'src/app/features/crm/components/crm-table/crm-table.component.ts',
    `import { CommonModule } from '@angular/common';
import { Component, Input } from '@angular/core';
import { CrmCustomerRow } from './crm-customer.model';

@Component({
  selector: 'app-crm-table',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './crm-table.component.html',
  styleUrl: './crm-table.component.scss',
})
export class CrmTableComponent {
  @Input() rows: CrmCustomerRow[] = [];

  formatContract(row: CrmCustomerRow): string {
    return row.annualContractVnd.toLocaleString('vi-VN') + ' ₫';
  }
}
`,
  );
  writeRepoFile(
    repoRoot,
    'src/app/features/crm/components/crm-table/crm-table.component.html',
    `<table class="crm-table">
  <thead>
    <tr>
      <th>Customer</th>
      <th>Company</th>
      <th>Tier</th>
      <th>ACV</th>
    </tr>
  </thead>
  <tbody>
    <tr *ngFor="let row of rows">
      <td>{{ row.fullName }}</td>
      <td>{{ row.companyName }}</td>
      <td>{{ row.tier }}</td>
      <td>{{ formatContract(row) }}</td>
    </tr>
  </tbody>
</table>
`,
  );
  writeRepoFile(
    repoRoot,
    'src/app/features/crm/components/crm-table/crm-table.component.scss',
    `.crm-table {
  width: 100%;
  border-collapse: collapse;
  background: #111827;
  color: #e5e7eb;

  th,
  td {
    padding: 10px 12px;
    border-bottom: 1px solid #374151;
    text-align: left;
  }
}
`,
  );
}

// ----------------------------------------------------------------------------
// Main Exported Generator Entrypoint
// ----------------------------------------------------------------------------

export async function ensureDemoAngularRepo(
  opts?: EnsureDemoRepoOptions,
): Promise<DemoRepoResult> {
  const repoPath = opts?.targetDir ? path.resolve(opts.targetDir) : getDefaultTargetDir();

  if (!opts?.force && hasValidDemoRepo(repoPath)) {
    return {
      repoPath,
      baseRef: BASE_BRANCH,
      headRef: HEAD_BRANCH,
      fileCount: countChangedFiles(repoPath),
    };
  }

  if (fs.existsSync(repoPath)) {
    fs.rmSync(repoPath, { recursive: true, force: true });
  }
  fs.mkdirSync(repoPath, { recursive: true });

  // Initialize git repo on `main`
  runGit(repoPath, ['init', '-b', BASE_BRANCH]);
  runGit(repoPath, ['config', 'user.name', 'Acme Platform Lead']);
  runGit(repoPath, ['config', 'user.email', 'lead@acme-commerce.local']);
  runGit(repoPath, ['config', 'core.autocrlf', 'false']);

  // 1. Clean Enterprise Angular 19 Baseline on `main`
  populateMainBranch(repoPath);
  runGit(repoPath, ['add', '-A']);
  runGit(
    repoPath,
    ['commit', '--no-verify', '-m', 'chore: initial Angular 19 enterprise baseline'],
    {
      GIT_AUTHOR_DATE: '2026-11-28T09:00:00+07:00',
      GIT_COMMITTER_DATE: '2026-11-28T09:00:00+07:00',
    },
  );

  // 2. Create messy multi-session PR branch `feature/mega-checkout-and-crm`
  runGit(repoPath, ['checkout', '-b', HEAD_BRANCH]);

  // Session 1 + Noise commit
  applySession1AndNoise(repoPath);
  runGit(repoPath, ['add', '-A']);
  runGit(
    repoPath,
    [
      'commit',
      '--no-verify',
      '-m',
      'feat(checkout): add modern checkout flow, openapi DTO codegen & snapshots',
    ],
    {
      GIT_AUTHOR_NAME: 'Minh Nguyen (AI Session 1)',
      GIT_AUTHOR_EMAIL: 'minh@acme-commerce.local',
      GIT_AUTHOR_DATE: '2026-12-03T10:15:00+07:00',
      GIT_COMMITTER_DATE: '2026-12-03T10:15:00+07:00',
    },
  );

  // Session 2 commit (Inconsistent AI session with old Angular patterns & AST bugs)
  applySession2MessyCrm(repoPath);
  runGit(repoPath, ['add', '-A']);
  runGit(
    repoPath,
    [
      'commit',
      '--no-verify',
      '-m',
      'feat(crm): scaffold customer directory, pipeline & ticket modals',
    ],
    {
      GIT_AUTHOR_NAME: 'Linh Tran (AI Session 2)',
      GIT_AUTHOR_EMAIL: 'linh@acme-commerce.local',
      GIT_AUTHOR_DATE: '2026-12-04T14:40:00+07:00',
      GIT_COMMITTER_DATE: '2026-12-04T14:40:00+07:00',
    },
  );

  // Session 3 commit (Duplicates, misplaced models, cross-feature imports, Blast Radius & auth gaps)
  applySession3ArchitectureAndRisks(repoPath);
  runGit(repoPath, ['add', '-A']);
  runGit(
    repoPath,
    [
      'commit',
      '--no-verify',
      '-m',
      'feat(crm,checkout): wire sync services, admin routes, local consts & BaseApiService getPaged options',
    ],
    {
      GIT_AUTHOR_NAME: 'Huy Pham (AI Session 3)',
      GIT_AUTHOR_EMAIL: 'huy@acme-commerce.local',
      GIT_AUTHOR_DATE: '2026-12-05T16:20:00+07:00',
      GIT_COMMITTER_DATE: '2026-12-05T16:20:00+07:00',
    },
  );

  fs.writeFileSync(path.join(repoPath, '.git', 'prism-fixture-version'), `${FIXTURE_VERSION}\n`, 'utf8');

  const fileCount = countChangedFiles(repoPath);

  return {
    repoPath,
    baseRef: BASE_BRANCH,
    headRef: HEAD_BRANCH,
    fileCount,
  };
}

// Allow direct execution via `pnpm --filter @prism/fixtures generate`
const isDirectRun =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === __filename;

if (isDirectRun) {
  const force = process.argv.includes('--force');
  ensureDemoAngularRepo({ force })
    .then((result) => {
      console.log(
        `[PrismReview Fixtures] Demo Angular repo ready at ${result.repoPath} (${result.baseRef}...${result.headRef}: ${result.fileCount} changed files)`,
      );
    })
    .catch((err) => {
      console.error('[PrismReview Fixtures] Failed to generate demo repo:', err);
      process.exit(1);
    });
}

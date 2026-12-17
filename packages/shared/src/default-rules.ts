import type { ReviewRule } from './types.js';

export const DEFAULT_REVIEW_RULES: ReviewRule[] = [
  // ── 1. Repo DNA & Duplicate Asset Rules (100% deterministic / local) ─────
  {
    id: 'dna-duplicate-constant',
    name: 'Trùng file/biến Constant đã có trong repo chung',
    description:
      'Phát hiện tạo mới file *.const.ts / enum / object constant khi project đã có constant chung trùng tên hoặc trùng giá trị literal.',
    enabled: true,
    engine: 'duplicate',
    category: 'duplicate',
    severity: 'high',
    globs: ['**/*.ts'],
    goodExample: `import { ORDER_STATUS } from '@shared/constants/order.constants';`,
    badExample: `// features/orders/my-order-status.const.ts\nexport const MY_ORDER_STATUS = { PENDING: 'PENDING', PAID: 'PAID' };`,
    source: 'builtin'
  },
  {
    id: 'dna-duplicate-helper',
    name: 'Tự viết lại Helper / Pipe / Utility đã có sẵn',
    description:
      'Phát hiện hàm tiện ích hoặc pipe mới tạo trùng tên hoặc trùng ý nghĩa >80% với file có sẵn trong shared/utils hoặc shared/pipes.',
    enabled: true,
    engine: 'duplicate',
    category: 'duplicate',
    severity: 'medium',
    globs: ['**/*.ts'],
    goodExample: `import { formatCurrencyVnd } from '@shared/utils/currency.util';`,
    badExample: `export function formatVndPrice(amount: number) { return amount.toLocaleString('vi-VN') + 'đ'; }`,
    source: 'builtin'
  },

  // ── 2. Project Structure & Naming Blueprint Rules ────────────────────────
  {
    id: 'struct-scattered-constants',
    name: 'Tạo file constant rải rác sai thư mục chuẩn',
    description:
      'Cấm tạo file *.const.ts / *.constants.ts / constants.ts nằm lẻ tẻ trong thư mục component hoặc sai thư mục constants/ chuẩn của project.',
    enabled: true,
    engine: 'structure',
    category: 'structure',
    severity: 'high',
    globs: ['**/*.const.ts', '**/*.constant.ts', '**/*.constants.ts', '**/constants.ts', '**/const.ts'],
    goodExample: `src/app/shared/constants/order.constants.ts`,
    badExample: `src/app/features/orders/components/order-card/order-card.const.ts`,
    source: 'builtin'
  },
  {
    id: 'struct-cross-feature-import',
    name: 'Import chéo nội bộ giữa 2 Feature module',
    description:
      'Feature A không được import trực tiếp file nội bộ của Feature B (phải đi qua shared/ hoặc public API index.ts).',
    enabled: true,
    engine: 'ast-builtin',
    category: 'structure',
    severity: 'high',
    globs: [
      '**/src/app/features/**/*.ts',
      '**/features/**/*.ts',
      '!**/shared/features/**',
      '!**/core/features/**',
      '!**/common/features/**',
      '!**/*.spec.ts',
      '!**/*.test.ts',
    ],
    excludeGlobs: ['**/shared/features/**', '**/*.spec.ts', '**/*.test.ts'],
    goodExample: `import { OrderSummary } from '@shared/models/order.model';`,
    badExample: `import { OrderHelper } from '../../orders/components/order-list/order.helper';`,
    source: 'builtin'
  },
  {
    id: 'struct-model-placement',
    name: 'Đặt interface/model lớn trực tiếp trong component hoặc sai folder',
    description:
      'File *.model.ts / *.interface.ts phải đặt trong thư mục models/ hoặc types/, không nằm lẫn trong components/.',
    enabled: true,
    engine: 'structure',
    category: 'structure',
    severity: 'medium',
    globs: ['**/*.model.ts', '**/*.interface.ts', '**/*.dto.ts'],
    source: 'builtin'
  },

  // ── 3. Intra-PR & Repo Consistency Drift Rules ───────────────────────────
  {
    id: 'drift-di-style',
    name: 'Không đồng nhất kiểu Dependency Injection (inject() vs constructor)',
    description:
      'Phát hiện file trong PR dùng kiểu DI khác với chuẩn chung của repo hoặc lệch với đa số file còn lại trong cùng PR (dấu hiệu code nhiều phiên AI không đồng nhất).',
    enabled: true,
    engine: 'consistency',
    category: 'consistency',
    severity: 'medium',
    globs: ['**/*.ts'],
    source: 'builtin'
  },
  {
    id: 'drift-state-style',
    name: 'Không đồng nhất quản lý state (Signals vs BehaviorSubject)',
    description:
      'Phát hiện trộn lẫn Signals và BehaviorSubject/Subject trong cùng PR hoặc đi ngược chuẩn repo.',
    enabled: true,
    engine: 'consistency',
    category: 'consistency',
    severity: 'medium',
    globs: ['**/*.ts'],
    source: 'builtin'
  },
  {
    id: 'drift-template-control-flow',
    name: 'Trộn lẫn cú pháp template (@if/@for vs *ngIf/*ngFor)',
    description:
      'Phát hiện file HTML dùng cú pháp structural directive cũ (*ngIf/*ngFor) trong khi repo/PR đã chuẩn hóa sang @if/@for.',
    enabled: true,
    engine: 'consistency',
    category: 'consistency',
    severity: 'medium',
    globs: ['**/*.html'],
    source: 'builtin'
  },
  {
    id: 'drift-change-detection',
    name: 'Lệch chuẩn Change Detection Strategy (Default vs OnPush)',
    description:
      'Phát hiện component dùng Default change detection trong khi chuẩn repo/PR dùng ChangeDetectionStrategy.OnPush.',
    enabled: true,
    engine: 'consistency',
    category: 'consistency',
    severity: 'medium',
    globs: ['**/*.ts', '!**/*.spec.ts', '!**/*.test.ts'],
    excludeGlobs: ['**/*.spec.ts', '**/*.test.ts'],
    source: 'builtin'
  },
  {
    id: 'drift-http-layer',
    name: 'Lệch chuẩn gọi API (HttpClient trực tiếp vs BaseApiService)',
    description:
      'Phát hiện file gọi HttpClient trực tiếp trong khi dự án đã có BaseApiService làm tầng gọi HTTP thống nhất.',
    enabled: true,
    engine: 'consistency',
    category: 'consistency',
    severity: 'medium',
    globs: ['**/*.ts'],
    source: 'builtin'
  },

  // ── 4. Deterministic Angular & TypeScript AST Rules (100% precision) ─────
  {
    id: 'ng-rxjs-subscribe-leak',
    name: 'RxJS .subscribe() có nguy cơ Memory Leak',
    description:
      'Gọi .subscribe() trong Component/Directive mà không có takeUntilDestroyed(), takeUntil(), first(), take(1) hoặc unsubscribe trong ngOnDestroy.',
    enabled: true,
    engine: 'ast-builtin',
    category: 'ast',
    severity: 'critical',
    globs: ['**/*.ts', '!**/*.spec.ts', '!**/*.test.ts'],
    excludeGlobs: ['**/*.spec.ts', '**/*.test.ts'],
    goodExample: `this.orderService.list$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(...);`,
    badExample: `this.orderService.list$.subscribe(data => this.items = data);`,
    source: 'builtin'
  },
  {
    id: 'ng-nested-subscribe',
    name: 'Nested .subscribe() bên trong .subscribe()',
    description:
      'Lồng subscribe trong subscribe làm khó kiểm soát luồng và thứ tự hủy stream; nên chuyển sang switchMap / concatMap / exhaustMap / mergeMap.',
    enabled: true,
    engine: 'ast-builtin',
    category: 'ast',
    severity: 'medium',
    globs: ['**/*.ts', '!**/*.spec.ts', '!**/*.test.ts'],
    excludeGlobs: ['**/*.spec.ts', '**/*.test.ts'],
    goodExample: `this.route.params.pipe(switchMap(p => this.api.getOrder(p['id']))).subscribe(...);`,
    badExample: `this.route.params.subscribe(p => { this.api.getOrder(p['id']).subscribe(...); });`,
    source: 'builtin'
  },
  {
    id: 'ng-missing-onpush',
    name: 'Component thiếu ChangeDetectionStrategy.OnPush',
    description:
      'Mọi Angular @Component cần khai báo changeDetection: ChangeDetectionStrategy.OnPush để tránh re-render toàn cây.',
    enabled: true,
    engine: 'ast-builtin',
    category: 'ast',
    severity: 'medium',
    globs: ['**/*.ts', '!**/*.spec.ts', '!**/*.test.ts'],
    excludeGlobs: ['**/*.spec.ts', '**/*.test.ts'],
    goodExample: `@Component({ ..., changeDetection: ChangeDetectionStrategy.OnPush })`,
    badExample: `@Component({ selector: 'app-foo', templateUrl: './foo.component.html' })`,
    source: 'builtin'
  },
  {
    id: 'ng-component-direct-http',
    name: 'Component inject trực tiếp HttpClient',
    description:
      'Vi phạm phân tầng kiến trúc: Component không được inject HttpClient trực tiếp mà phải gọi qua Service/Facade.',
    enabled: true,
    engine: 'ast-builtin',
    category: 'structure',
    severity: 'high',
    globs: ['**/*.ts', '!**/*.spec.ts', '!**/*.test.ts'],
    excludeGlobs: ['**/*.spec.ts', '**/*.test.ts'],
    source: 'builtin'
  },
  {
    id: 'ng-template-method-call',
    name: 'Gọi method trực tiếp trong HTML Template',
    description:
      'Biểu thức {{ computeSomething(item) }} trong template chạy lại ở mọi chu kỳ Change Detection; nên thay bằng computed() signal hoặc Pure Pipe.',
    enabled: true,
    engine: 'ast-builtin',
    category: 'ast',
    severity: 'high',
    globs: ['**/*.html', '!**/*.spec.ts', '!**/*.test.ts'],
    excludeGlobs: ['**/*.spec.ts', '**/*.test.ts'],
    goodExample: `{{ item.price | currencyVnd }} hoặc {{ totalSignal() }}`,
    badExample: `{{ formatTotalPrice(item) }}`,
    source: 'builtin'
  },
  {
    id: 'ng-for-missing-track',
    name: '*ngFor hoặc @for thiếu trackBy / track theo định danh',
    description:
      'Vòng lặp *ngFor thiếu trackBy (hoặc @for track $index trên danh sách có thêm/xóa) gây re-create DOM không cần thiết.',
    enabled: true,
    engine: 'ast-builtin',
    category: 'ast',
    severity: 'medium',
    globs: ['**/*.html', '!**/*.spec.ts', '!**/*.test.ts'],
    excludeGlobs: ['**/*.spec.ts', '**/*.test.ts'],
    source: 'builtin'
  },
  {
    id: 'ng-xss-innerhtml',
    name: 'Binding [innerHTML] không qua DomSanitizer / nguy cơ XSS',
    description:
      'Gán trực tiếp dữ liệu động vào [innerHTML] hoặc gọi DOM XSS sinks / bypassSecurityTrust* không qua sanitizer có thể gây lỗ hổng XSS.',
    enabled: true,
    engine: 'ast-builtin',
    category: 'security',
    severity: 'critical',
    globs: ['**/*.html', '**/*.ts', '!**/*.spec.ts', '!**/*.test.ts'],
    excludeGlobs: ['**/*.spec.ts', '**/*.test.ts'],
    source: 'builtin'
  },
  {
    id: 'ts-explicit-any-or-ignore',
    name: 'Dùng kiểu any, as any hoặc @ts-ignore',
    description:
      'Cấm dùng any / as any / @ts-ignore làm mất an toàn kiểu TypeScript trong code production.',
    enabled: true,
    engine: 'ast-builtin',
    category: 'ast',
    severity: 'medium',
    globs: ['**/*.ts', '!**/*.spec.ts', '!**/*.test.ts', '!**/*.d.ts'],
    excludeGlobs: ['**/*.spec.ts', '**/*.test.ts', '**/*.d.ts'],
    source: 'builtin'
  },
  {
    id: 'ts-console-log',
    name: 'Còn sót console.log / debugger trong code',
    description:
      'Xóa các câu lệnh debug console.log / debugger trước khi merge PR.',
    enabled: true,
    engine: 'ast-builtin',
    category: 'ast',
    severity: 'low',
    globs: ['**/*.ts', '!**/*.spec.ts', '!**/*.test.ts'],
    excludeGlobs: ['**/*.spec.ts', '**/*.test.ts'],
    source: 'builtin'
  },
  {
    id: 'scss-hardcoded-hex',
    name: 'Hardcode mã màu HEX trong SCSS/CSS thay vì dùng design token',
    description:
      'Nên dùng biến CSS/SCSS design token (var(--color-*), $primary) thay vì hardcode mã màu HEX rải rác.',
    enabled: true,
    engine: 'ast-builtin',
    category: 'ast',
    severity: 'low',
    globs: ['**/*.scss', '**/*.css'],
    source: 'builtin'
  },
  {
    id: 'ng-effect-signal-write',
    name: 'Ghi Signal đồng bộ bên trong Angular effect() (ast-grep)',
    description:
      'Gọi .set() hoặc .update() đồng bộ trong effect() để suy dẫn/đồng bộ state có thể gây re-run thừa; ưu tiên dùng computed() hoặc linkedSignal() (bỏ qua effect quản lý timer/DOM side-effect có cleanup).',
    enabled: true,
    engine: 'ast-grep',
    astGrepLanguage: 'typescript',
    pattern: 'effect(() => { $$$BEFORE $SIG.set($$$VAL) $$$AFTER })',
    category: 'ast',
    severity: 'medium',
    globs: ['**/*.ts', '!**/*.spec.ts', '!**/*.test.ts'],
    excludeGlobs: ['**/*.spec.ts', '**/*.test.ts'],
    goodExample: `readonly doubled = computed(() => this.count() * 2);`,
    badExample: `effect(() => { this.doubled.set(this.count() * 2); });`,
    source: 'builtin'
  },
  {
    id: 'hygiene-unused-export',
    name: 'Export thừa / File mới trong PR không được sử dụng',
    description:
      'Phát hiện symbol hoặc file mới tạo trong PR (thường sót lại sau nhiều phiên AI code) nhưng không có bất kỳ nơi nào trong PR hay repo import.',
    enabled: true,
    engine: 'ast-builtin',
    category: 'structure',
    severity: 'medium',
    globs: ['**/*.ts', '!**/*.spec.ts', '!**/*.routes.ts', '!**/index.ts'],
    source: 'builtin'
  },
  {
    id: 'hygiene-circular-dependency',
    name: 'Phát sinh vòng lặp Import (Circular Dependency)',
    description:
      'Phát hiện chuỗi import vòng tròn mới tạo ra trong PR (VD: A → B → A) gây lỗi runtime DI của Angular hoặc vỡ tree-shaking.',
    enabled: true,
    engine: 'ast-builtin',
    category: 'structure',
    severity: 'high',
    globs: ['**/*.ts', '!**/*.spec.ts'],
    source: 'builtin'
  },
  {
    id: 'hygiene-copy-paste-block',
    name: 'Khối code copy-paste trùng lặp giữa nhiều file trong PR',
    description:
      'Phát hiện 2+ file mới trong cùng PR lặp lại nguyên khối logic dài giống nhau (≥10 dòng thực thi), nên tách ra shared helper/component.',
    enabled: true,
    engine: 'duplicate',
    category: 'duplicate',
    severity: 'medium',
    globs: ['**/*.ts', '!**/*.spec.ts'],
    source: 'builtin'
  },

  // ── 4b. Full-Stack (React / Next.js / NestJS) & FE↔BE Contract Bridge Rules
  {
    id: 'nextjs-client-server-boundary',
    name: 'Vi phạm ranh giới Next.js Client / Server Component',
    description:
      "Phát hiện Client Component ('use client') import module server-only (fs, prisma, next/headers...) hoặc Server Component gọi React client hooks / browser globals (window, document) mà thiếu 'use client'.",
    enabled: true,
    engine: 'ast-builtin',
    category: 'ast',
    severity: 'high',
    globs: ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx', '!**/*.spec.*', '!**/*.test.*'],
    excludeGlobs: ['**/*.spec.*', '**/*.test.*'],
    goodExample: `// Server Component gọi DB trực tiếp; Client Component có 'use client' chỉ gọi Server Action hoặc fetch API`,
    badExample: `'use client';\nimport { prisma } from '@/lib/prisma';`,
    source: 'builtin'
  },
  {
    id: 'react-useeffect-missing-cleanup',
    name: 'React useEffect thiếu hàm cleanup tài nguyên',
    description:
      'Phát hiện useEffect / useLayoutEffect đăng ký addEventListener, setInterval, setTimeout, WebSocket, Observer hoặc subscription mà không trả về hàm cleanup.',
    enabled: true,
    engine: 'ast-builtin',
    category: 'ast',
    severity: 'high',
    globs: ['**/*.tsx', '**/*.jsx', '**/*.ts', '**/*.js', '!**/*.spec.*', '!**/*.test.*'],
    excludeGlobs: ['**/*.spec.*', '**/*.test.*'],
    goodExample: `useEffect(() => {\n  const id = setInterval(tick, 1000);\n  return () => clearInterval(id);\n}, []);`,
    badExample: `useEffect(() => {\n  setInterval(tick, 1000);\n}, []);`,
    source: 'builtin'
  },
  {
    id: 'react-dangerously-set-innerhtml',
    name: 'Dùng dangerouslySetInnerHTML không qua bộ lọc XSS',
    description:
      'Chèn HTML thô vào dangerouslySetInnerHTML mà chưa làm sạch bằng DOMPurify.sanitize() gây nguy cơ Cross-Site Scripting (XSS) nghiêm trọng.',
    enabled: true,
    engine: 'ast-builtin',
    category: 'security',
    severity: 'critical',
    globs: ['**/*.{tsx,jsx,ts,mts,js,mjs}', '!**/*.spec.*', '!**/*.test.*'],
    excludeGlobs: ['**/*.spec.*', '**/*.test.*'],
    goodExample: `<div dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(html) }} />`,
    badExample: `<div dangerouslySetInnerHTML={{ __html: rawHtml }} />`,
    source: 'builtin'
  },
  {
    id: 'react-index-as-key',
    name: 'Dùng chỉ số mảng (index) làm React JSX key',
    description:
      'Sử dụng tham số index trong .map((item, idx) => <Row key={idx} />) gây sai state và re-render DOM lỗi khi danh sách thêm/xóa/sắp xếp.',
    enabled: true,
    engine: 'ast-builtin',
    category: 'ast',
    severity: 'medium',
    globs: ['**/*.tsx', '**/*.jsx', '!**/*.spec.*', '!**/*.test.*'],
    excludeGlobs: ['**/*.spec.*', '**/*.test.*'],
    goodExample: `{items.map((item) => <OrderRow key={item.id} item={item} />)}`,
    badExample: `{items.map((item, index) => <OrderRow key={index} item={item} />)}`,
    source: 'builtin'
  },
  {
    id: 'nestjs-missing-auth-guard',
    name: 'Backend / NestJS mutation route thiếu Auth Guard / @UseGuards() / @Public()',
    description:
      'Endpoint thay đổi dữ liệu (@Post, @Put, @Patch, @Delete trên NestJS hoặc Express/Fastify route) phải khai báo @UseGuards(...) / auth middleware hoặc đánh dấu @Public() tường minh.',
    enabled: true,
    engine: 'ast-builtin',
    category: 'security',
    severity: 'critical',
    globs: ['**/*.{ts,mts,cts,js,mjs,cjs}', '!**/*.spec.*', '!**/*.test.*'],
    excludeGlobs: ['**/*.spec.*', '**/*.test.*'],
    goodExample: `@UseGuards(JwtAuthGuard)\n@Post('orders')\ncreateOrder(@Body() dto: CreateOrderDto) {}`,
    badExample: `@Post('orders')\ncreateOrder(@Body() dto: CreateOrderDto) {}`,
    source: 'builtin'
  },
  {
    id: 'nestjs-unvalidated-body',
    name: 'NestJS @Body() không dùng DTO class để validate',
    description:
      'Tham số @Body() khai báo kiểu any / unknown / object / Record / inline type khiến NestJS ValidationPipe không thể kiểm tra dữ liệu đầu vào tại runtime.',
    enabled: true,
    engine: 'ast-builtin',
    category: 'ast',
    severity: 'medium',
    globs: ['**/*.{ts,mts,cts,js,mjs,cjs}', '!**/*.spec.*', '!**/*.test.*'],
    excludeGlobs: ['**/*.spec.*', '**/*.test.*'],
    goodExample: `@Post()\ncreate(@Body() dto: CreateOrderDto) {}`,
    badExample: `@Post()\ncreate(@Body() payload: Record<string, unknown>) {}`,
    source: 'builtin'
  },
  {
    id: 'nestjs-raw-sql-interpolation',
    name: 'Nội suy chuỗi trực tiếp trong Raw SQL (SQL Injection)',
    description:
      'Ghép chuỗi hoặc nội suy biến ${...} trực tiếp vào truy vấn SQL (.query(), .execute(), .where(), $queryRawUnsafe) gây lỗ hổng SQL Injection nghiêm trọng.',
    enabled: true,
    engine: 'ast-builtin',
    category: 'security',
    severity: 'critical',
    globs: ['**/*.{ts,mts,cts,tsx,js,mjs,cjs,jsx}', '!**/*.spec.*', '!**/*.test.*'],
    excludeGlobs: ['**/*.spec.*', '**/*.test.*'],
    goodExample: `await this.db.query('SELECT * FROM users WHERE id = $1', [userId]);`,
    badExample: `await this.db.query(\`SELECT * FROM users WHERE id = \${userId}\`);`,
    source: 'builtin'
  },
  {
    id: 'nestjs-n-plus-one-loop',
    name: 'Truy vấn DB / HTTP với await bên trong vòng lặp (N+1)',
    description:
      'Thực hiện await truy vấn DB/repository/HTTP tuần tự trong for/while gây bài toán N+1 query, tăng độ trễ và cạn connection pool.',
    enabled: true,
    engine: 'ast-builtin',
    category: 'ast',
    severity: 'high',
    globs: ['**/*.{ts,mts,cts,tsx,js,mjs,cjs,jsx}', '!**/*.spec.*', '!**/*.test.*'],
    excludeGlobs: ['**/*.spec.*', '**/*.test.*'],
    goodExample: `const orders = await this.orderRepo.findBy({ id: In(orderIds) });`,
    badExample: `for (const id of orderIds) { const order = await this.orderRepo.findOneBy({ id }); }`,
    source: 'builtin'
  },
  {
    id: 'fullstack-api-contract-drift',
    name: 'Lệch hợp đồng API giữa Frontend và Backend (FE↔BE Contract Drift)',
    description:
      'Đối chiếu AST các lời gọi HTTP phía Frontend (Angular/React/Next.js) với endpoint & DTO phía Backend (NestJS/Express) để phát hiện sai HTTP method hoặc lệch field DTO.',
    enabled: true,
    engine: 'structure',
    category: 'ast',
    severity: 'high',
    globs: ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx', '!**/*.spec.*', '!**/*.test.*'],
    excludeGlobs: ['**/*.spec.*', '**/*.test.*'],
    goodExample: `// Shared DTO contract khớp giữa Frontend HttpClient.post<OrderDto>('/api/orders') và Backend @Post('orders'): OrderDto`,
    badExample: `// Frontend gọi PUT /api/orders với field totalAmount nhưng Backend chỉ có PATCH /api/orders với field totalPrice`,
    source: 'builtin'
  },

  // ── 5. Scoped Semantic AI Auditors (Claude Code / Codex CLI) ─────────────
  {
    id: 'ai-business-logic-and-edge-cases',
    name: 'Phân tích Logic nghiệp vụ, Race Condition & Edge Cases',
    description:
      'Kiểm tra luồng nghiệp vụ giữa .ts và .html: null/undefined handling, double-submit, loading/error state bị thiếu, race condition khi switch tab/param, sai logic điều kiện.',
    enabled: true,
    engine: 'ai-scoped',
    category: 'ai-logic',
    severity: 'high',
    globs: ['**/*.ts', '**/*.tsx', '**/*.html', '!**/*.spec.*', '!**/*.test.*', '!**/*.d.ts'],
    excludeGlobs: ['**/*.spec.*', '**/*.test.*', '**/*.d.ts'],
    triggers: ['subscribe', 'http', 'submit', 'save', 'delete', 'pay', 'effect', 'computed', 'Router'],
    promptInstruction:
      'Review this Angular logical unit (TS + HTML paired together) for REAL bugs only: business logic errors, race conditions, double-click submit bugs, missing error/loading/empty states, stale closures, broken template bindings, or null-dereference risks. Ignore formatting/nitpicks.',
    source: 'builtin'
  },
  {
    id: 'ai-architecture-and-reuse',
    name: 'Kiểm tra Chuẩn kiến trúc, Tái sử dụng code dùng chung & Tính đồng nhất',
    description:
      'Đối chiếu code mới với Repo DNA (danh sách constants/utils/services/components có sẵn + Golden Patterns của project) để chỉ ra chỗ nào nên tái sử dụng hoặc tách layer đúng chuẩn.',
    enabled: true,
    engine: 'ai-scoped',
    category: 'structure',
    severity: 'high',
    globs: ['**/*.ts'],
    triggers: ['export const', 'export enum', 'export class', 'export function', '@Injectable', '@Component'],
    promptInstruction:
      'Compare the newly added code against the provided Repo DNA (existing shared constants, helpers, services, and Golden Patterns). Flag whenever the author reinvented an existing shared constant/helper/model, placed business logic in a dumb component, or drifted from the project conventions.',
    source: 'builtin'
  },
  {
    id: 'ai-security-and-auth',
    name: 'Kiểm tra Bảo mật, Auth Guard, Token & API Contract',
    description:
      'Kiểm tra route mới có quên AuthGuard/RoleGuard, lưu token nhạy cảm vào localStorage không an toàn, lộ thông tin qua query param, hoặc thay đổi breaking API contract.',
    enabled: true,
    engine: 'ai-scoped',
    category: 'security',
    severity: 'critical',
    globs: ['**/*.ts', '**/*.tsx', '!**/*.spec.*', '!**/*.test.*', '!**/*.d.ts'],
    excludeGlobs: ['**/*.spec.*', '**/*.test.*', '**/*.d.ts'],
    triggers: ['canActivate', 'HttpInterceptor', 'localStorage', 'sessionStorage', 'token', 'password', 'role', 'permission'],
    promptInstruction:
      'Audit routing, auth guards, interceptors, and API service changes for missing route guards, authorization bypass, insecure token storage, sensitive PII leakage, or breaking API request/response contract changes.',
    source: 'builtin'
  }
];

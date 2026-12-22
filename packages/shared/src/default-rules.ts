import type { ReviewRule } from './types.js';

type Severity = ReviewRule['severity'];

/** A deterministic rule from the pack of one language or framework. */
function packRule(
  pack: string,
  id: string,
  severity: Severity,
  globs: string[],
  name: string,
  description: string,
  extra: Partial<ReviewRule> = {},
): ReviewRule {
  return {
    id, name, description, pack, severity, globs,
    enabled: true, source: 'builtin', engine: 'ast-builtin', category: 'ast', ...extra,
  };
}

const JAVA = ['**/*.java'];
const PYTHON = ['**/*.py'];
const CSHARP = ['**/*.cs'];
const PHP = ['**/*.php'];
const RUBY = ['**/*.rb'];
const GO = ['**/*.go'];
const SQL = ['**/*.sql'];

/** Contradictions any language can contain; each language still gets its own rule to tune or switch off. */
const redundantLogic = (pack: string, key: string, globs: string[], extra = ''): ReviewRule =>
  packRule(pack, `${key}-redundant-logic`, 'high', globs, `${pack}: logic thừa hoặc gõ nhầm`,
    `Hai vế giống nhau, điều kiện else-if lặp lại, hai nhánh giống hệt${extra}.`);

const sqlConcat = (pack: string, key: string, globs: string[]): ReviewRule =>
  packRule(pack, `${key}-sql-concat`, 'high', globs, `${pack}: nối chuỗi vào câu SQL`,
    'Giá trị được nối vào câu SQL thay vì đi qua tham số.', { category: 'security' });

const LANGUAGE_PACKS: ReviewRule[] = [
  redundantLogic('Java', 'java', JAVA, ', gán biến cho chính nó'),
  packRule('Java', 'java-string-equality', 'high', JAVA, 'So sánh chuỗi bằng ==', '== so sánh hai đối tượng, không so nội dung chuỗi.'),
  packRule('Java', 'java-bigdecimal', 'high', JAVA, 'Dùng sai BigDecimal', 'new BigDecimal(0.1) bị lệch giá trị, equals so cả số chữ số thập phân.'),
  packRule('Java', 'java-ignored-result', 'high', JAVA, 'Bỏ quên kết quả của hàm trên String', 'String không thay đổi được, phải gán lại kết quả.'),
  packRule('Java', 'java-swallowed-error', 'high', JAVA, 'Java: lỗi bị nuốt mất', 'return trong finally, khối catch rỗng.'),
  sqlConcat('Java', 'java', JAVA),
  packRule('Spring', 'spring-proxy-private', 'medium', JAVA, 'Annotation của Spring trên method private',
    '@Transactional, @Async, @Cacheable… chạy qua proxy nên không có tác dụng trên method private.', { requires: [{ stack: 'spring' }] }),
  packRule('Doma', 'doma-raw-embed', 'low', SQL, 'Doma: chèn nguyên văn vào câu SQL', '/*# x */ không đi qua tham số.',
    { category: 'security', requires: [{ stack: 'doma' }] }),
  packRule('MyBatis', 'mybatis-raw-embed', 'low', ['**/*.xml'], 'MyBatis: chèn nguyên văn vào câu SQL', '${x} không đi qua tham số, khác với #{x}.',
    { category: 'security', requires: [{ stack: 'mybatis' }] }),

  packRule('SQL', 'sql-null-comparison', 'high', SQL, 'So sánh với NULL bằng = hoặc <>', 'Điều kiện = NULL / <> NULL không bao giờ đúng.'),
  packRule('SQL', 'sql-unknown-column', 'high', SQL, 'Cột không có trong bảng', 'SQL dùng cột mà class entity ánh xạ bảng đó không khai báo.'),
  packRule('SQL', 'sql-unbounded-write', 'medium', SQL, 'UPDATE/DELETE không có WHERE', 'Câu lệnh tác động lên toàn bộ bảng.'),

  redundantLogic('Python', 'python', PYTHON, ', mã không chạy tới'),
  packRule('Python', 'python-identity-comparison', 'high', PYTHON, 'So sánh giá trị bằng is', 'is kiểm tra cùng một đối tượng, không so giá trị.'),
  packRule('Python', 'python-assert-tuple', 'high', PYTHON, 'assert với tuple luôn đúng', 'assert (điều kiện, "thông báo") không bao giờ báo lỗi.'),
  packRule('Python', 'python-shared-default', 'high', PYTHON, 'Giá trị mặc định bị dùng chung giữa các lần gọi', 'Tham số mặc định dạng list/dict bị chính hàm đó sửa.'),
  packRule('Python', 'python-swallowed-error', 'high', PYTHON, 'Python: lỗi bị nuốt mất', 'return trong finally, except rỗng.'),
  sqlConcat('Python', 'python', PYTHON),

  redundantLogic('Go', 'go', GO, ', mã không chạy tới'),
  sqlConcat('Go', 'go', GO),

  redundantLogic('C#', 'csharp', CSHARP),
  packRule('C#', 'csharp-swallowed-error', 'medium', CSHARP, 'throw ex làm mất stack trace', 'throw ex; ghi đè nơi phát sinh lỗi, throw; thì giữ nguyên.'),
  sqlConcat('C#', 'csharp', CSHARP),

  redundantLogic('PHP', 'php', PHP, ', mã không chạy tới'),
  packRule('PHP', 'php-swallowed-error', 'high', PHP, 'PHP: lỗi bị nuốt mất', 'return trong finally làm mất exception.'),
  sqlConcat('PHP', 'php', PHP),

  redundantLogic('Ruby', 'ruby', RUBY),
  sqlConcat('Ruby', 'ruby', RUBY),

  redundantLogic('Rust', 'rust', ['**/*.rs']),
  redundantLogic('C/C++', 'cpp', ['**/*.{c,h,cc,cpp,cxx,hpp}']),

  redundantLogic('TypeScript', 'ts', ['**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'], ', gán biến cho chính nó'),
  packRule('TypeScript', 'ts-swallowed-error', 'high', ['**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'], 'TypeScript: lỗi bị nuốt mất', 'return trong finally làm mất exception.'),
];

/** What a specialist of one framework looks for. Only the packs of the project under review reach the AI. */
const stackAudit = (
  pack: string,
  id: string,
  globs: string[],
  requires: NonNullable<ReviewRule['requires']>,
  promptInstruction: string,
): ReviewRule => ({
  id: `ai-${id}`, name: `AI chuyên ${pack}`, pack, globs, requires, promptInstruction,
  description: `AI kiểm tra các lỗi đặc thù của ${pack}. Chỉ chạy với project dùng ${pack}.`,
  enabled: true, source: 'builtin', engine: 'ai-scoped', category: 'ai-logic', severity: 'high',
  excludeGlobs: ['**/*.spec.*', '**/*.test.*'],
});

const WEB = ['**/*.{ts,tsx,js,jsx,mjs,cjs}'];
const STACK_AUDITS: ReviewRule[] = [
  stackAudit('Angular', 'angular', ['**/*.ts', '**/*.html'], [{ stack: 'angular' }],
    'Template and class must agree: missing or renamed members, wrong event payloads, null access before data arrives. Subscriptions to long-lived streams without teardown, switchMap/exhaustMap/concatMap chosen wrongly for search versus submit, stale responses overwriting newer ones, form controls disabled or patched so that values are lost, ExpressionChanged errors, signal writes in effects.'),
  stackAudit('React', 'react', WEB, [{ stack: 'react' }],
    'Hook dependencies that capture stale values, effects without cleanup or with races between requests, state updated from an outdated snapshot, state mutated in place, conditional hooks, keys that move state between items, props copied into state and never refreshed.'),
  stackAudit('Next.js', 'nextjs', WEB, [{ stack: 'nextjs' }],
    'Secrets or server modules reaching client components, server actions and route handlers without authorization or input validation, per-user data cached or statically rendered, missing revalidation after a mutation, hydration mismatches.'),
  stackAudit('Vue', 'vue', ['**/*.vue', '**/*.{ts,js}'], [{ stack: 'vue' }],
    'Reactivity lost by destructuring props or reactive objects, watchers that miss nested or initial changes, async watchers that race, props mutated in a child, listeners or timers left after unmount.'),
  stackAudit('NestJS', 'nestjs', WEB, [{ stack: 'nestjs' }],
    'Endpoints without the guards their neighbours use, DTOs without effective validation, floating promises, several writes that need one transaction, request-scoped data kept in singleton providers.'),
  stackAudit('Express/Fastify', 'node-http', WEB, [{ stack: 'express' }, { stack: 'fastify' }],
    'Rejected promises that never reach the error handler, code continuing after a response was sent, middleware order that skips authentication, unvalidated input.'),
  stackAudit('Firebase Functions', 'firebase-functions', WEB, [{ stack: 'firebase-functions' }],
    'Callable or HTTP functions that trust client-supplied ids instead of the verified auth context, promises not awaited before returning, non-idempotent background triggers that may run twice, triggers that write to the path they listen on, reads and writes that need a transaction.'),
  stackAudit('Spring', 'spring', ['**/*.{java,kt}'], [{ stack: 'spring' }],
    'Transactional, async or cached methods called through `this` so the proxy is skipped, checked exceptions that do not roll back, remote calls or mail inside a transaction, mutable state in singleton beans, endpoints missing the authorization their neighbours have, objects loaded by id without checking the owner, request bodies without @Valid, read-then-write updates without locking.'),
  stackAudit('Doma', 'doma', ['**/*.java', '**/*.sql'], [{ stack: 'doma' }],
    'Two-way SQL: conditional blocks that leave dangling AND/OR or drop a filter when a parameter is null, bind names and types that do not match the DAO method, literal test values left without a bind comment, LEFT JOIN turned into an inner join by a WHERE condition, missing delete-flag or tenant conditions that sibling queries apply, count and list queries with different filters.'),
  stackAudit('MyBatis', 'mybatis', ['**/*.java', '**/*.xml'], [{ stack: 'mybatis' }],
    'Mapper parameters that do not match the interface, dynamic conditions that remove every filter, ${} used for values, result maps missing new columns, foreach over an empty list.'),
  stackAudit('JPA', 'jpa', ['**/*.{java,kt}'], [{ stack: 'jpa' }],
    'Lazy relations used outside the transaction, queries per row in loops, cascade or orphanRemoval that deletes more than intended, equals/hashCode on generated ids, bulk updates that leave the persistence context stale.'),
  stackAudit('Django', 'django', PYTHON, [{ stack: 'django' }],
    'Querysets not limited to the current user, missing permission checks, queries in loops without select_related/prefetch_related, read-modify-write without F() or select_for_update, side effects before the transaction commits, model changes without a migration.'),
  stackAudit('FastAPI', 'fastapi', PYTHON, [{ stack: 'fastapi' }],
    'Blocking calls inside async endpoints, missing authentication dependencies, response models leaking internal fields, sessions shared or not closed, background tasks using a closed session.'),
  stackAudit('Flask', 'flask', PYTHON, [{ stack: 'flask' }],
    'Routes without the login or role checks of their neighbours, unescaped output, state in module globals, database sessions not rolled back after an error.'),
  stackAudit('Go', 'go', GO, [{ stack: 'go' }],
    'Errors dropped or shadowed, nil dereference after an ignored error, goroutines that never end, data races on maps and captured variables, missing Close or Rollback, context not passed on, defer inside loops, typed nil in an interface.'),
  stackAudit('ASP.NET Core', 'aspnet', CSHARP, [{ stack: 'aspnet' }, { stack: 'efcore' }],
    'Blocking on async code, async void, DbContext shared between threads or captured by singletons, missing [Authorize], over-posting into entities, queries evaluated in loops, IDisposable not disposed, cancellation tokens ignored.'),
  stackAudit('Laravel', 'laravel', PHP, [{ stack: 'laravel' }],
    'Mass assignment of protected fields, missing policy or gate checks, queries in loops without eager loading, several writes without a transaction, validation rules that allow more than intended, jobs dispatched before commit.'),
  stackAudit('Rails', 'rails', RUBY, [{ stack: 'rails' }],
    'Records found without scoping to the current user, strong parameters that permit too much, queries in loops, callbacks or validations skipped by update_column(s), jobs enqueued before commit.'),
  stackAudit('Rust', 'rust', ['**/*.rs'], [{ stack: 'rust' }],
    'unwrap/expect or indexing reachable from outside input, locks held across await, blocking calls in async tasks, lossy `as` casts and overflow, errors discarded with `let _`, unsafe blocks whose stated conditions no longer hold.'),
  stackAudit('Flutter', 'flutter', ['**/*.dart'], [{ stack: 'flutter' }],
    'BuildContext or setState used after an await without a mounted check, controllers, subscriptions, timers and listeners not disposed, futures created inside build, `!` on values that can be null, late fields read before they are set, providers watched in callbacks, offline and error states not handled.'),
  stackAudit('Android', 'android', ['**/*.{kt,java}'], [{ stack: 'android' }],
    'Work outliving its lifecycle, leaked Context or View, blocking calls on the main thread, state lost on configuration change, missing permission checks, exported components without protection.'),
];

/** Rules written before packs existed, grouped by the prefix of their id. */
const PACK_BY_PREFIX: Array<[RegExp, string, ReviewRule['requires']?]> = [
  [/^drift-di-style$/, 'Angular', [{ stack: 'angular', min: 14 }]],
  [/^drift-state-style$/, 'Angular', [{ stack: 'angular', min: 16 }]],
  [/^drift-template-control-flow$/, 'Angular', [{ stack: 'angular', min: 17 }]],
  [/^ng-effect-signal-write$/, 'Angular', [{ stack: 'angular', min: 16 }]],
  [/^(?:ng|drift)-/, 'Angular', [{ stack: 'angular' }]],
  [/^nextjs-/, 'Next.js', [{ stack: 'nextjs' }]],
  [/^react-/, 'React', [{ stack: 'react' }]],
  [/^nestjs-(?:raw-sql|n-plus)/, 'Node.js'],
  [/^nestjs-/, 'NestJS', [{ stack: 'nestjs' }]],
  [/^scss-/, 'CSS'],
  [/^fullstack-/, 'Full-stack'],
  [/^(?:ts|dna|struct|hygiene)-/, 'TypeScript'],
];

function withPack(rule: ReviewRule): ReviewRule {
  if (rule.pack) return rule;
  const entry = PACK_BY_PREFIX.find(([re]) => re.test(rule.id));
  return entry ? { ...rule, pack: entry[1], ...(entry[2] ? { requires: entry[2] } : {}) } : rule;
}

const CORE_RULES: ReviewRule[] = [
  {
    id: 'ts-example-regression', name: 'Hàm trả sai kết quả ví dụ',
    description: 'So sánh kết quả hàm thuần với ví dụ @example có sẵn trước thay đổi.',
    enabled: true, engine: 'ast-builtin', category: 'ast', severity: 'high',
    globs: ['**/*.{ts,tsx,cts,mts,js,jsx,mjs,cjs}'], source: 'builtin'
  },
  {
    id: 'ts-nullable-flow', name: 'Truy cập giá trị có thể rỗng',
    description: 'TypeScript báo nguy cơ truy cập null hoặc undefined trên dòng mới sau đối chiếu với bản gốc.',
    enabled: true, engine: 'ast-builtin', category: 'ast', severity: 'high',
    globs: ['**/*.{ts,tsx,cts,mts,js,jsx,mjs,cjs}'], source: 'builtin'
  },
  {
    id: 'ts-guard-change', name: 'Thay đổi điều kiện điều khiển',
    description: 'Ghi nhận thay đổi && và || ở điều kiện if hoặc toán tử ba ngôi để reviewer xác nhận ý định.',
    enabled: true, mode: 'shadow', engine: 'ast-builtin', category: 'ast', severity: 'medium',
    globs: ['**/*.{ts,tsx,cts,mts,js,jsx,mjs,cjs}'], source: 'builtin'
  },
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
  {
    id: 'dna-copied-code',
    name: 'Chép lại hàm đã có',
    description:
      'So nội dung từng hàm mới với mọi hàm trong repo (bỏ qua tên biến và kiểu dữ liệu) để tìm hàm bị chép lại, kể cả khi đã đổi tên. Là lỗi khi hàm gốc import dùng được ngay, còn lại là góp ý.',
    enabled: true,
    engine: 'duplicate',
    category: 'duplicate',
    severity: 'medium',
    globs: ['**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}'],
    source: 'builtin'
  },
  {
    id: 'dna-copy-drift',
    name: 'Sửa một bản, quên bản song song',
    description:
      'Hàm vừa sửa trước đây giống hệt một hàm cùng tên ở file khác, và bản kia vẫn giữ code cũ.',
    enabled: true,
    engine: 'duplicate',
    category: 'consistency',
    severity: 'low',
    globs: ['**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}'],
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
  {
    id: 'struct-unusual-folder',
    name: 'Đặt file khác chỗ so với thói quen của repo',
    description:
      'Khi từ 90% file cùng loại (*.pipe.ts, *.enum.ts, *.constants.ts...) nằm dưới một thư mục, file mới đặt chỗ khác sẽ được góp ý. Thư mục chuẩn lấy từ chính repo.',
    enabled: true,
    engine: 'structure',
    category: 'structure',
    severity: 'low',
    globs: ['**/*.ts', '**/*.tsx'],
    source: 'builtin'
  },
  {
    id: 'struct-unusual-import',
    name: 'Import chéo khi các phần khác của repo không làm vậy',
    description:
      'Khi không quá 2% file dưới features/, modules/, pages/ hoặc domains/ import thẳng file của phần khác, import chéo mới sẽ được góp ý.',
    enabled: true,
    engine: 'structure',
    category: 'structure',
    severity: 'medium',
    globs: ['**/*.ts', '**/*.tsx'],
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
      'Kiểm tra luồng nghiệp vụ: giá trị rỗng, thao tác lặp, trạng thái lỗi bị thiếu, race condition, sai logic điều kiện.',
    enabled: true,
    engine: 'ai-scoped',
    category: 'ai-logic',
    severity: 'high',
    globs: ['**/*.{ts,tsx,js,jsx,mjs,cjs,html,vue,svelte,java,kt,py,go,cs,php,rb,rs,dart,swift,sql,xml,c,cc,cpp,h,hpp}'],
    excludeGlobs: ['**/*.spec.*', '**/*.test.*', '**/*.d.ts'],
    promptInstruction:
      'Review this logical unit for REAL bugs only: business logic errors, race conditions, repeated submission or processing, missing error and empty states, wrong conditions and boundaries, or null dereference. Ignore formatting/nitpicks.',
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
    globs: ['**/*.{ts,tsx,js,jsx,mjs,cjs,html,vue,svelte,java,kt,py,go,cs,php,rb,rs,dart,swift,sql,xml,c,cc,cpp,h,hpp}'],
    excludeGlobs: ['**/*.spec.*', '**/*.test.*', '**/*.d.ts'],
    triggers: ['canActivate', 'HttpInterceptor', 'localStorage', 'sessionStorage', 'token', 'password', 'secret', 'role', 'permission', 'auth', 'permitAll', 'csrf', 'cors', 'session', 'cookie'],
    promptInstruction:
      'Audit entry points, authentication and API changes for missing authorization checks, authorization bypass, insecure storage of credentials, sensitive PII leakage, or breaking API request/response contract changes.',
    source: 'builtin'
  }
];

export const DEFAULT_REVIEW_RULES: ReviewRule[] = [...LANGUAGE_PACKS, ...CORE_RULES, ...STACK_AUDITS].map(withPack);

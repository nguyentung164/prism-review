import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { RepoDNA, ReviewRule } from '@prism/shared';
import { describe, expect, it } from 'vitest';
import {
  compileRuleHeuristically,
  extractForbiddenBacktickToken
} from '../ai/rule-compiler.js';
import { runAngularAstRules } from '../analyzer/angular-ast-rules.js';
import { detectDuplicateAssets } from '../analyzer/duplicate-detector.js';
import { parseUnifiedDiff } from '../git/diff-parser.js';
import { sanitizeLegacyImportedRule } from '../rules/loader.js';
import { importRepoRules } from '../rules/repo-guidelines.js';

function makeEmptyDna(): RepoDNA {
  return {
    repoPath: '/tmp/test-repo',
    repoName: 'test-repo',
    scannedAt: new Date().toISOString(),
    commitSha: 'abc123',
    totalFilesScanned: 0,
    assets: [],
    folderRules: [],
    goldenPatterns: {
      diStyle: 'constructor',
      stateStyle: 'rxjs',
      controlFlowStyle: 'structural-star',
      changeDetectionDefault: 'Default',
      componentStyle: 'ngmodule',
      sharedConstantsDirs: [],
      sharedUtilsDirs: [],
      sharedModelsDirs: [],
      sharedComponentsDirs: [],
      stats: {
        totalComponents: 0,
        injectCount: 0,
        constructorCount: 0,
        signalsCount: 0,
        behaviorSubjectCount: 0,
        onPushCount: 0,
        modernControlFlowCount: 0,
        legacyControlFlowCount: 0,
        standaloneCount: 0
      }
    }
  };
}

describe('Structure & NgModule rule compilation / false-positive regressions', () => {
  it('compiles NgModule standalone:false rule with parenthetical example path into ast-regex + excludeGlobs (never blanket allowedPaths)', () => {
    const prompt =
      'NgModule là pattern chính: component khai báo `standalone: false` và đăng ký trong `<feature>.module.ts`. Chỉ viết standalone khi thư mục đó đã dùng standalone (ví dụ `A/shared/components/ai-agent/**`).';
    const { rule } = compileRuleHeuristically({
      repoPath: '/tmp/test-repo',
      naturalLanguage: prompt,
      provider: 'heuristic'
    });

    expect(rule.engine).toBe('ast-regex');
    expect(rule.allowedPaths).toBeUndefined();
    expect(rule.pattern).toContain('standalone');
    expect(rule.excludeGlobs).toContain('**/A/shared/components/ai-agent/**');

    // Editing an unrelated line in an existing NgModule component must produce ZERO findings
    const modifiedDiff = parseUnifiedDiff(
      [
        'diff --git a/program-code/frontend/src/app/shared/components/dropdown/dropdown.component.ts b/program-code/frontend/src/app/shared/components/dropdown/dropdown.component.ts',
        '--- a/program-code/frontend/src/app/shared/components/dropdown/dropdown.component.ts',
        '+++ b/program-code/frontend/src/app/shared/components/dropdown/dropdown.component.ts',
        '@@ -87,4 +87,5 @@',
        '   agencyForMaster: { numberField: "agencyCompanyCd", nameField: "agencyCompanyName" },',
        '+  inventoryMaterialCategory: { nameField: "categoryName" },',
        '   code: {}'
      ].join('\n')
    );
    modifiedDiff[0].newContent = [
      '@Component({ selector: "app-dropdown", standalone: false })',
      'export class DropdownComponent {',
      '  config = { inventoryMaterialCategory: { nameField: "categoryName" } };',
      '}'
    ].join('\n');

    const cleanFindings = runAngularAstRules(
      modifiedDiff,
      [rule],
      makeEmptyDna(),
      'run-ngmodule-ok',
      new Map([[modifiedDiff[0].path, 'u1']])
    );
    expect(cleanFindings).toHaveLength(0);

    // Adding standalone: true outside the exception folder MUST be caught
    const violatingDiff = parseUnifiedDiff(
      [
        'diff --git a/program-code/frontend/src/app/modules/orders/order.component.ts b/program-code/frontend/src/app/modules/orders/order.component.ts',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/program-code/frontend/src/app/modules/orders/order.component.ts',
        '@@ -0,0 +1,4 @@',
        '+@Component({',
        '+  selector: "app-order",',
        '+  standalone: true',
        '+})'
      ].join('\n')
    );
    violatingDiff[0].newContent = '@Component({\n  selector: "app-order",\n  standalone: true\n})';

    const hitFindings = runAngularAstRules(
      violatingDiff,
      [rule],
      makeEmptyDna(),
      'run-ngmodule-hit',
      new Map([[violatingDiff[0].path, 'u2']])
    );
    expect(hitFindings.some((f) => f.ruleId === rule.id && f.line === 3)).toBe(true);

    // Adding standalone: true INSIDE the exception folder A/shared/components/ai-agent/** MUST be allowed
    const allowedExceptionDiff = parseUnifiedDiff(
      [
        'diff --git a/program-code/frontend/src/app/A/shared/components/ai-agent/chat.component.ts b/program-code/frontend/src/app/A/shared/components/ai-agent/chat.component.ts',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/program-code/frontend/src/app/A/shared/components/ai-agent/chat.component.ts',
        '@@ -0,0 +1,4 @@',
        '+@Component({',
        '+  selector: "app-ai-chat",',
        '+  standalone: true',
        '+})'
      ].join('\n')
    );
    allowedExceptionDiff[0].newContent =
      '@Component({\n  selector: "app-ai-chat",\n  standalone: true\n})';

    const exceptionFindings = runAngularAstRules(
      allowedExceptionDiff,
      [rule],
      makeEmptyDna(),
      'run-ngmodule-exc',
      new Map([[allowedExceptionDiff[0].path, 'u3']])
    );
    expect(exceptionFindings).toHaveLength(0);
  });

  it('pure folder-placement structure rules (no code pattern) only flag added/renamed files, never unrelated modified edits', () => {
    const structRule: ReviewRule = {
      id: 'custom-struct-const-folder',
      name: 'Constants must live in shared/constants',
      description: 'Tất cả file constant phải đặt trong shared/constants/',
      enabled: true,
      engine: 'structure',
      category: 'structure',
      severity: 'medium',
      globs: ['**/*.const.ts'],
      allowedPaths: ['**/shared/constants/**'],
      source: 'project'
    };

    const modifiedLegacy = parseUnifiedDiff(
      [
        'diff --git a/src/app/modules/legacy/dropdown.const.ts b/src/app/modules/legacy/dropdown.const.ts',
        '--- a/src/app/modules/legacy/dropdown.const.ts',
        '+++ b/src/app/modules/legacy/dropdown.const.ts',
        '@@ -10,2 +10,3 @@',
        ' export const CONFIG = {',
        '+  item: 1,',
        ' };'
      ].join('\n')
    );

    const addedWrongPlace = parseUnifiedDiff(
      [
        'diff --git a/src/app/modules/legacy/new-item.const.ts b/src/app/modules/legacy/new-item.const.ts',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/src/app/modules/legacy/new-item.const.ts',
        '@@ -0,0 +1,1 @@',
        '+export const NEW_ITEM = 1;'
      ].join('\n')
    );

    const findingsMod = runAngularAstRules(
      modifiedLegacy,
      [structRule],
      makeEmptyDna(),
      'run-mod',
      new Map([[modifiedLegacy[0].path, 'u1']])
    );
    expect(findingsMod).toHaveLength(0);

    const findingsAdd = runAngularAstRules(
      addedWrongPlace,
      [structRule],
      makeEmptyDna(),
      'run-add',
      new Map([[addedWrongPlace[0].path, 'u2']])
    );
    expect(findingsAdd).toHaveLength(1);
    expect(findingsAdd[0].ruleId).toBe(structRule.id);
    // Custom structure rules MUST emit `custom-rule` (NOT `ast-100`)
    expect(findingsAdd[0].source).toBe('custom-rule');
    expect(findingsAdd[0].ruleEngine).toBe('structure');
    expect(findingsAdd[0].confidence).toBeLessThan(1.0);
  });

  it('still compiles explicit folder-placement rules with allow/disallow cues into engine: structure', () => {
    const { rule } = compileRuleHeuristically({
      repoPath: '/tmp/test-repo',
      naturalLanguage:
        'Tất cả file constant phải đặt trong `shared/constants/`, không đặt trong `features/components/`.',
      provider: 'heuristic'
    });
    expect(rule.engine).toBe('structure');
    expect(rule.allowedPaths).toContain('**/shared/constants/**');
    expect(rule.disallowedPaths).toContain('**/features/components/**');
  });

  it('clause-local backtick guard never inverts allowed exception tokens like "ngoài MessageConstant" and catches RuntimeException instead', () => {
    const backendPrompt =
      'Lỗi nghiệp vụ: `throw new WarningException(ValidationUtils.createExceptionMessages(MessageConstant.Wxxxx, "<tên trường tiếng Nhật>"))`. Không dùng chuỗi mã lỗi rời rạc ngoài `MessageConstant`, không throw `RuntimeException` chung, không tự bắt rồi trả lỗi thủ công; `GlobalExceptionHandler` lo việc map.';

    expect(extractForbiddenBacktickToken(backendPrompt)).toBe('RuntimeException');

    const { rule } = compileRuleHeuristically({
      repoPath: '/tmp/test-repo',
      naturalLanguage: backendPrompt,
      provider: 'heuristic'
    });
    expect(rule.engine).toBe('ast-regex');
    expect(rule.pattern).toBe('\\bRuntimeException\\b');
    expect(rule.pattern).not.toContain('MessageConstant');
    expect(rule.pattern).not.toContain('WarningException');

    // Valid WarningException + MessageConstant usage MUST have 0 false positives
    const validJavaDiff = parseUnifiedDiff(
      [
        'diff --git a/program-code/backend/src/InventoryStockLogic.java b/program-code/backend/src/InventoryStockLogic.java',
        '--- a/program-code/backend/src/InventoryStockLogic.java',
        '+++ b/program-code/backend/src/InventoryStockLogic.java',
        '@@ -380,2 +380,3 @@',
        ' if (parsed.lines().isEmpty()) {',
        '+  throw new WarningException(MessageConstant.W0131);',
        ' }'
      ].join('\n')
    );
    validJavaDiff[0].newContent =
      'if (parsed.lines().isEmpty()) {\n  throw new WarningException(MessageConstant.W0131);\n}';

    const validHits = runAngularAstRules(
      validJavaDiff,
      [{ ...rule, globs: ['**/*.java'] }],
      makeEmptyDna(),
      'run-java-ok',
      new Map([[validJavaDiff[0].path, 'u-java-1']])
    );
    expect(validHits).toHaveLength(0);

    // Violating RuntimeException MUST be caught with source = 'custom-rule' & ruleEngine = 'ast-regex'
    const badJavaDiff = parseUnifiedDiff(
      [
        'diff --git a/program-code/backend/src/InventoryStockLogic.java b/program-code/backend/src/InventoryStockLogic.java',
        '--- a/program-code/backend/src/InventoryStockLogic.java',
        '+++ b/program-code/backend/src/InventoryStockLogic.java',
        '@@ -1,2 +1,3 @@',
        ' if (bad) {',
        '+  throw new RuntimeException("boom");',
        ' }'
      ].join('\n')
    );
    badJavaDiff[0].newContent = 'if (bad) {\n  throw new RuntimeException("boom");\n}';

    const badHits = runAngularAstRules(
      badJavaDiff,
      [{ ...rule, globs: ['**/*.java'] }],
      makeEmptyDna(),
      'run-java-bad',
      new Map([[badJavaDiff[0].path, 'u-java-2']])
    );
    expect(badHits).toHaveLength(1);
    expect(badHits[0].source).toBe('custom-rule');
    expect(badHits[0].ruleEngine).toBe('ast-regex');
    expect(badHits[0].confidence).toBeLessThan(1.0);

    // Contrast-only or conditional sentences must downgrade safely to ai-scoped (never invert!)
    expect(
      extractForbiddenBacktickToken('Không dùng chuỗi mã lỗi rời rạc ngoài `MessageConstant`.')
    ).toBeNull();
    expect(
      extractForbiddenBacktickToken('Nếu không dùng `MessageConstant` thì sẽ bị sai chuẩn.')
    ).toBeNull();

    const contrastOnly = compileRuleHeuristically({
      repoPath: '/tmp/test-repo',
      naturalLanguage: 'Không dùng chuỗi mã lỗi rời rạc ngoài `MessageConstant`.',
      provider: 'heuristic'
    });
    expect(contrastOnly.rule.engine).toBe('ai-scoped');
  });

  it('defaults heuristic-imported ast-regex and structure rules from AGENTS.md to shadow mode', async () => {
    const tmpRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-shadow-import-'));
    try {
      await fs.writeFile(
        path.join(tmpRepo, 'AGENTS.md'),
        [
          '# Frontend Guidelines',
          '- NgModule là pattern chính: component khai báo `standalone: false` và đăng ký trong `<feature>.module.ts`. Chỉ viết standalone khi thư mục đó đã dùng standalone (ví dụ `A/shared/components/ai-agent/**`).',
          '- Tất cả file constant phải đặt trong `shared/constants/`, không đặt trong `features/components/`.'
        ].join('\n'),
        'utf-8'
      );

      const imported = await importRepoRules({
        repoPath: tmpRepo,
        provider: 'heuristic',
        save: false
      });

      const staticImported = imported.importedRules.filter(
        (r) => r.engine === 'ast-regex' || r.engine === 'structure'
      );
      expect(staticImported.length).toBeGreaterThanOrEqual(2);
      for (const rule of staticImported) {
        expect(rule.mode).toBe('shadow');
      }
    } finally {
      await fs.rm(tmpRepo, { recursive: true, force: true });
    }
  });

  it('does NOT falsely flag per-feature FORM_CONTROL_KEY across sibling modules, while still catching genuine shared-repo constant duplicates', () => {
    const dna = makeEmptyDna();
    dna.assets = [
      {
        id: 'program-code/frontend/src/app/modules/bill/request/common/form-config.ts:FORM_CONTROL_KEY:4',
        name: 'FORM_CONTROL_KEY',
        kind: 'constant',
        filePath: 'program-code/frontend/src/app/modules/bill/request/common/form-config.ts',
        line: 4,
        exported: true,
        isSharedLocation: false,
        tokens: ['form', 'control', 'key', 'bill', 'request', 'category', 'name'],
        literalValues: ['billRequestNo', 'billingDate', 'categoryName', 'supplierCode', 'taxAmount']
      },
      {
        id: 'program-code/frontend/src/app/shared/constants/order-status.const.ts:ORDER_STATUS:1',
        name: 'ORDER_STATUS',
        kind: 'constant',
        filePath: 'program-code/frontend/src/app/shared/constants/order-status.const.ts',
        line: 1,
        exported: true,
        isSharedLocation: true,
        tokens: ['order', 'status', 'draft', 'submitted', 'approved'],
        literalValues: ['ORDER_DRAFT', 'ORDER_SUBMITTED', 'ORDER_APPROVED', 'ORDER_REJECTED']
      }
    ];

    // 1. Sibling feature modal with its own screen-specific FORM_CONTROL_KEY (shares 1 generic field `categoryName`)
    const featureFormDiff = parseUnifiedDiff(
      [
        'diff --git a/program-code/frontend/src/app/modules/modal/inventory-estimate-link/form-config.ts b/program-code/frontend/src/app/modules/modal/inventory-estimate-link/form-config.ts',
        '--- a/program-code/frontend/src/app/modules/modal/inventory-estimate-link/form-config.ts',
        '+++ b/program-code/frontend/src/app/modules/modal/inventory-estimate-link/form-config.ts',
        '@@ -1,6 +1,7 @@',
        " import { FormBuilder } from '@angular/forms';",
        ' ',
        ' export const FORM_CONTROL_KEY = {',
        "-  ACCOUNT_CODE: 'accountCode',",
        "+  CATEGORY_ID_1: 'categoryId1',",
        "+  CATEGORY_NAME: 'categoryName',",
        "   ZEST_ESTIMATE_ITEM_ID: 'tZestEstimateItemsId'",
        ' };'
      ].join('\n')
    );
    featureFormDiff[0].newContent = [
      "import { FormBuilder } from '@angular/forms';",
      '',
      'export const FORM_CONTROL_KEY = {',
      "  CATEGORY_ID_1: 'categoryId1',",
      "  CATEGORY_NAME: 'categoryName',",
      "  ZEST_ESTIMATE_ITEM_ID: 'tZestEstimateItemsId'",
      '};'
    ].join('\n');

    const fpResult = detectDuplicateAssets(
      featureFormDiff,
      dna,
      'run-form-key-ok',
      new Map([[featureFormDiff[0].path, 'u-form']])
    );
    expect(fpResult.findings).toHaveLength(0);

    // 2. Genuine duplicate of shared/constants/order-status.const.ts MUST still be caught!
    const realDupDiff = parseUnifiedDiff(
      [
        'diff --git a/program-code/frontend/src/app/modules/orders/order-status.ts b/program-code/frontend/src/app/modules/orders/order-status.ts',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/program-code/frontend/src/app/modules/orders/order-status.ts',
        '@@ -0,0 +1,6 @@',
        '+export const ORDER_STATUS = {',
        "+  DRAFT: 'ORDER_DRAFT',",
        "+  SUBMITTED: 'ORDER_SUBMITTED',",
        "+  APPROVED: 'ORDER_APPROVED',",
        "+  REJECTED: 'ORDER_REJECTED'",
        '+};'
      ].join('\n')
    );
    realDupDiff[0].newContent = [
      'export const ORDER_STATUS = {',
      "  DRAFT: 'ORDER_DRAFT',",
      "  SUBMITTED: 'ORDER_SUBMITTED',",
      "  APPROVED: 'ORDER_APPROVED',",
      "  REJECTED: 'ORDER_REJECTED'",
      '};'
    ].join('\n');

    const realDupResult = detectDuplicateAssets(
      realDupDiff,
      dna,
      'run-real-dup',
      new Map([[realDupDiff[0].path, 'u-dup']])
    );
    expect(realDupResult.findings).toHaveLength(1);
    expect(realDupResult.findings[0].ruleId).toBe('dna-duplicate-constant');
    expect(realDupResult.findings[0].source).toBe('repo-dna');
  });

  it('auto-sanitizes legacy inverted imported-* ast-regex and structure rules on load', () => {
    // 1. Legacy inverted \bMessageConstant\b -> repaired to \bRuntimeException\b
    const legacyMessageConst: ReviewRule = {
      id: 'imported-be-loi-nghiep-vu-throw-new-warn-26270c',
      name: 'Lỗi nghiệp vụ',
      description:
        'Lỗi nghiệp vụ: `throw new WarningException(ValidationUtils.createExceptionMessages(MessageConstant.Wxxxx, "<tên trường tiếng Nhật>"))`. Không dùng chuỗi mã lỗi rời rạc ngoài `MessageConstant`, không throw `RuntimeException` chung, không tự bắt rồi trả lỗi thủ công; `GlobalExceptionHandler` lo việc map. (Imported from program-code/backend/AGENTS.md)',
      enabled: true,
      engine: 'ast-regex',
      category: 'ast',
      severity: 'high',
      globs: ['program-code/backend/**'],
      pattern: '\\bMessageConstant\\b',
      badExample: '// Violates rule\nMessageConstant(...)',
      mustMatch: ['// Violates rule\nMessageConstant(...)'],
      source: 'project'
    };
    const repairedMessageRule = sanitizeLegacyImportedRule(legacyMessageConst);
    expect(repairedMessageRule.engine).toBe('ast-regex');
    expect(repairedMessageRule.pattern).toBe('\\bRuntimeException\\b');

    // 2. Legacy inverted \bParamsDto\b, \bApiService\.handleSuccess\b, \bAppForm\b -> downgraded to ai-scoped
    const legacyParamsDto: ReviewRule = {
      id: 'imported-be-dto-theo-package-man-hinh-pa-fffb97',
      name: 'DTO theo package',
      description:
        'DTO theo package màn hình: `ParamsDto` (request), `SearchConditionDto extends QueryOptions` (điều kiện tìm kiếm), `ResponseDto`/`XxxDto` (kết quả). Không dùng Java `record` làm DTO hợp đồng hoặc trả raw `Map` thay DTO cho item danh sách. (Imported from program-code/backend/AGENTS.md)',
      enabled: true,
      engine: 'ast-regex',
      category: 'ast',
      severity: 'high',
      globs: ['program-code/backend/**'],
      pattern: '\\bParamsDto\\b',
      badExample: '// Violates rule\nParamsDto(...)',
      source: 'project'
    };
    const repairedParams = sanitizeLegacyImportedRule(legacyParamsDto);
    expect(repairedParams.engine).toBe('ai-scoped');
    expect(repairedParams.pattern).toBeUndefined();

    const legacyToast: ReviewRule = {
      id: 'imported-fe-toast-message-tu-server-do-a-3b7cce',
      name: 'Toast message',
      description:
        'Toast message từ server do `ApiService.handleSuccess` hiển thị tự động → không tự show toast lại trong callback. (Imported from program-code/frontend/AGENTS.md)',
      enabled: true,
      engine: 'ast-regex',
      category: 'duplicate',
      severity: 'high',
      globs: ['program-code/frontend/**'],
      pattern: '\\bApiService\\.handleSuccess\\b',
      badExample: '// Violates rule\nApiService.handleSuccess(...)',
      source: 'project'
    };
    expect(sanitizeLegacyImportedRule(legacyToast).engine).toBe('ai-scoped');

    const legacyAppForm: ReviewRule = {
      id: 'imported-mobile-dung-appform-apptextformfiel-3eb79a',
      name: 'AppForm',
      description:
        'Dùng `AppForm`/`AppTextFormField` cho ô nhập có kiểm tra lỗi, dùng design token trong `lib/app/theme/` (không hard-code màu). (Imported from program-code/mobile-app/AGENTS.md)',
      enabled: true,
      engine: 'ast-regex',
      category: 'security',
      severity: 'high',
      globs: ['program-code/mobile-app/**'],
      pattern: '\\bAppForm\\b',
      badExample: '// Violates rule\nAppForm(...)',
      source: 'project'
    };
    expect(sanitizeLegacyImportedRule(legacyAppForm).engine).toBe('ai-scoped');

    // 3. Valid explicitly prohibited \bHttpClient\b MUST stay intact
    const validHttpClient: ReviewRule = {
      id: 'imported-fe-chi-goi-qua-a-core-services--a2586a',
      name: 'API service',
      description:
        'Chỉ gọi qua `A/core/services/api.service.ts`. Không dùng `HttpClient` trực tiếp. (Imported from program-code/frontend/AGENTS.md)',
      enabled: true,
      engine: 'ast-regex',
      category: 'ast',
      severity: 'high',
      globs: ['program-code/frontend/**'],
      pattern: '\\bHttpClient\\b',
      source: 'project'
    };
    const preservedHttp = sanitizeLegacyImportedRule(validHttpClient);
    expect(preservedHttp.engine).toBe('ast-regex');
    expect(preservedHttp.pattern).toBe('\\bHttpClient\\b');

    // 4. Legacy confirm regex is tightened with negative lookbehind so service.confirm(...) never FPs
    const legacyConfirm: ReviewRule = {
      id: 'imported-fe-xac-nhan-roi-goi-api-execute-a6f0ec',
      name: 'Confirm dialog',
      description:
        'Xác nhận rồi gọi API: `SharedConfirmService.confirm({...})`. (Imported from program-code/frontend/AGENTS.md)',
      enabled: true,
      engine: 'ast-regex',
      category: 'ast',
      severity: 'medium',
      globs: ['program-code/frontend/**'],
      pattern: '\\b(window\\.)?(alert|confirm|prompt)\\s*\\(',
      source: 'project'
    };
    const repairedConfirm = sanitizeLegacyImportedRule(legacyConfirm);
    const confirmRe = new RegExp(repairedConfirm.pattern!);
    expect(confirmRe.test('SharedConfirmService.confirm({ message: "ok" })')).toBe(false);
    expect(confirmRe.test('window.confirm("Are you sure?")')).toBe(true);
    expect(confirmRe.test('confirm("Are you sure?")')).toBe(true);

    // 5. Legacy NgModule structure rule with parenthetical allowedPaths -> ast-regex + excludeGlobs
    const legacyNgModule: ReviewRule = {
      id: 'imported-fe-ngmodule-la-pattern-chinh-co-2454b5',
      name: 'NgModule standalone:false',
      description:
        'NgModule là pattern chính: component khai báo `standalone: false` và đăng ký trong `<feature>.module.ts`. Chỉ viết standalone khi thư mục đó đã dùng standalone (ví dụ `A/shared/components/ai-agent/**`). (Imported from program-code/frontend/AGENTS.md)',
      enabled: true,
      engine: 'structure',
      category: 'structure',
      severity: 'high',
      globs: ['program-code/frontend/**'],
      allowedPaths: ['**/A/shared/components/ai-agent/**'],
      source: 'project'
    };
    const repairedNgModule = sanitizeLegacyImportedRule(legacyNgModule);
    expect(repairedNgModule.engine).toBe('ast-regex');
    expect(repairedNgModule.allowedPaths).toBeUndefined();
    expect(repairedNgModule.pattern).toContain('standalone');
    expect(repairedNgModule.excludeGlobs).toContain('**/A/shared/components/ai-agent/**');
  });
});

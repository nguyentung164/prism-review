import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Finding } from '@prism/shared';
import { checkRegexSafety } from '../rules/dry-run.js';
import { loadCustomRules } from '../rules/loader.js';
import {
  learnTeamReviewMemory,
  loadTeamMemoryProfile,
  matchFindingsWithTeamMemory,
  saveTeamMemoryRulesToRepo,
  type RawHistoricalPrComment,
} from '../rules/team-memory.js';

const tempDirs: string[] = [];

function createTempRepoDir(prefix = 'prism-team-memory-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

const SYNTHETIC_GITHUB_COMMENTS: RawHistoricalPrComment[] = [
  // 3x OnPush change detection comments
  {
    prNumber: 284,
    author: 'techlead-tung',
    path: 'src/app/features/crm/components/lead-card/lead-card.component.ts',
    body: 'Please add ChangeDetectionStrategy.OnPush to LeadCardComponent so Angular does not re-check the whole tree.',
    url: 'https://github.com/acme/prism-app/pull/284#discussion_r1',
  },
  {
    prNumber: 312,
    author: 'techlead-tung',
    path: 'src/app/features/orders/components/order-row/order-row.component.ts',
    body: 'Component này đang thiếu ChangeDetectionStrategy.OnPush — nhớ bật OnPush chuẩn của team nhé.',
    url: 'https://github.com/acme/prism-app/pull/312#discussion_r2',
  },
  {
    prNumber: 325,
    author: 'senior-linh',
    path: 'src/app/features/checkout/components/cart-summary/cart-summary.component.ts',
    body: 'Always set changeDetection: ChangeDetectionStrategy.OnPush on standalone components.',
    url: 'https://github.com/acme/prism-app/pull/325#discussion_r3',
  },

  // 3x RxJS subscribe leak / takeUntilDestroyed comments
  {
    prNumber: 284,
    author: 'techlead-tung',
    path: 'src/app/features/crm/components/lead-detail/lead-detail.component.ts',
    body: 'This .subscribe() will cause a memory leak when the user navigates away — pipe it with takeUntilDestroyed(this.destroyRef).',
    url: 'https://github.com/acme/prism-app/pull/284#discussion_r4',
  },
  {
    prNumber: 299,
    author: 'senior-linh',
    path: 'src/app/features/orders/components/order-list/order-list.component.ts',
    body: 'RxJS subscribe leak: thiếu takeUntilDestroyed() hoặc unsubscribe trong ngOnDestroy.',
    url: 'https://github.com/acme/prism-app/pull/299#discussion_r5',
  },
  {
    prNumber: 318,
    author: 'techlead-tung',
    path: 'src/app/features/billing/components/invoice-view/invoice-view.component.ts',
    body: 'Never leave a bare .subscribe() in a component — use takeUntilDestroyed or AsyncPipe.',
    url: 'https://github.com/acme/prism-app/pull/318#discussion_r6',
  },

  // 2x Cross-feature import violation (features/crm -> features/checkout)
  {
    prNumber: 305,
    author: 'arch-minh',
    path: 'src/app/features/crm/services/crm-sync.service.ts',
    body: 'Cross-feature import violation: features/crm must not import internal services from features/checkout. Move the shared DTO to shared/.',
    url: 'https://github.com/acme/prism-app/pull/305#discussion_r7',
  },
  {
    prNumber: 320,
    author: 'techlead-tung',
    path: 'src/app/features/crm/components/crm-panel/crm-panel.component.ts',
    body: 'Không được import chéo từ features/checkout vào trong features/crm — vi phạm biên giới kiến trúc.',
    url: 'https://github.com/acme/prism-app/pull/320#discussion_r8',
  },

  // 2x Explicit any / type safety comments
  {
    prNumber: 291,
    author: 'senior-linh',
    path: 'src/app/features/orders/services/order-mapper.service.ts',
    body: 'Avoid explicit any here (`payload: any`); please define a strict OrderPayload interface for type safety.',
    url: 'https://github.com/acme/prism-app/pull/291#discussion_r9',
  },
  {
    prNumber: 312,
    author: 'arch-minh',
    path: 'src/app/features/crm/services/crm-api.service.ts',
    body: 'Không dùng `as any` hay `@ts-ignore`, hãy khai báo type cụ thể hoặc dùng unknown.',
    url: 'https://github.com/acme/prism-app/pull/312#discussion_r10',
  },
];

function makeFinding(overrides: Partial<Finding>): Finding {
  return {
    id: overrides.id ?? 'f-1',
    runId: 'run-1',
    unitId: 'unit-1',
    filePath: overrides.filePath ?? 'src/app/features/orders/order.component.ts',
    line: overrides.line ?? 10,
    side: 'RIGHT',
    category: overrides.category ?? 'ast',
    severity: overrides.severity ?? 'high',
    source: 'ast-100',
    ruleId: overrides.ruleId ?? 'ng-missing-onpush',
    ruleName: overrides.ruleName ?? 'Test rule',
    title: overrides.title ?? 'Test finding',
    message: overrides.message ?? 'Test finding message',
    decision: 'pending',
    verified: true,
    confidence: 1,
    ...overrides,
  };
}

describe('Team Review Memory (Feature #5)', () => {
  it('clusters 10 synthetic GitHub PR review comments into patterns, boundaries, topReviewers and persists team-dna.json', async () => {
    const repoPath = createTempRepoDir();

    const profile = await learnTeamReviewMemory({
      repoPath,
      maxPrs: 50,
      githubFetcherOverride: async () => SYNTHETIC_GITHUB_COMMENTS,
    });

    expect(profile.totalCommentsAnalyzed).toBe(10);
    expect(profile.scannedPrCount).toBe(8); // PRs 284, 291, 299, 305, 312, 318, 320, 325
    expect(profile.warning).toBeUndefined();

    // Top reviewers sorted by commentCount desc
    expect(profile.topReviewers[0]).toEqual({ login: 'techlead-tung', commentCount: 5 });
    expect(profile.topReviewers.map((r) => r.login)).toContain('senior-linh');
    expect(profile.topReviewers.map((r) => r.login)).toContain('arch-minh');

    // Patterns discovered
    const byId = new Map(profile.patterns.map((p) => [p.id, p]));
    expect(byId.has('tm-ng-onpush')).toBe(true);
    expect(byId.get('tm-ng-onpush')?.occurrences).toBe(3);
    expect(byId.get('tm-ng-onpush')?.examplePrNumbers).toEqual([325, 312, 284]);

    expect(byId.has('tm-rxjs-subscribe-leak')).toBe(true);
    expect(byId.get('tm-rxjs-subscribe-leak')?.occurrences).toBe(3);
    expect(byId.get('tm-rxjs-subscribe-leak')?.exampleComments.length).toBe(3);

    expect(byId.has('tm-cross-feature-import')).toBe(true);
    expect(byId.get('tm-cross-feature-import')?.occurrences).toBe(2);

    expect(byId.has('tm-explicit-any')).toBe(true);
    expect(byId.get('tm-explicit-any')?.occurrences).toBe(2);

    // Every ast-regex suggestedRule must pass checkRegexSafety
    for (const pattern of profile.patterns) {
      if (pattern.suggestedRule.engine === 'ast-regex') {
        expect(pattern.suggestedRule.pattern).toBeTruthy();
        expect(checkRegexSafety(pattern.suggestedRule.pattern!).safe).toBe(true);
      }
    }

    // Architectural Boundary Matrix mined features/crm -> features/checkout
    const crmToCheckout = profile.boundaries.find(
      (b) => b.fromCluster === 'features/crm' && b.forbiddenTarget === 'features/checkout'
    );
    expect(crmToCheckout).toBeDefined();
    expect(crmToCheckout?.examplePrNumbers).toEqual([320, 305]);
    expect(crmToCheckout?.enabled).toBe(true);

    // Persisted cleanly to .review-rules/team-dna.json and reloadable
    const dnaFile = path.join(repoPath, '.review-rules', 'team-dna.json');
    expect(fs.existsSync(dnaFile)).toBe(true);

    const reloaded = await loadTeamMemoryProfile(repoPath);
    expect(reloaded).not.toBeNull();
    expect(reloaded?.id).toBe(profile.id);
    expect(reloaded?.patterns.length).toBe(profile.patterns.length);
    expect(reloaded?.boundaries.length).toBe(profile.boundaries.length);
  });

  it('merges selected patterns and boundaries into .review-rules/rules.json without duplicates and updates team-dna.json', async () => {
    const repoPath = createTempRepoDir();

    const profile = await learnTeamReviewMemory({
      repoPath,
      githubFetcherOverride: async () => SYNTHETIC_GITHUB_COMMENTS,
    });

    const crmBoundary = profile.boundaries.find(
      (b) => b.fromCluster === 'features/crm' && b.forbiddenTarget === 'features/checkout'
    );
    expect(crmBoundary).toBeDefined();

    const firstSave = await saveTeamMemoryRulesToRepo(
      repoPath,
      ['tm-rxjs-subscribe-leak', 'tm-explicit-any'],
      [crmBoundary!.id]
    );

    expect(firstSave.savedRulesCount).toBe(2);
    expect(firstSave.savedBoundariesCount).toBe(1);
    expect(fs.existsSync(firstSave.rulesFilePath)).toBe(true);

    const rulesAfterFirst = loadCustomRules(repoPath);
    expect(rulesAfterFirst.map((r) => r.id)).toContain('team-memory-rxjs-subscribe-leak');
    expect(rulesAfterFirst.map((r) => r.id)).toContain('team-memory-explicit-any');
    expect(rulesAfterFirst.map((r) => r.id)).toContain(`team-memory-${crmBoundary!.id}`);
    expect(rulesAfterFirst.length).toBe(3);

    // Saving again with the same IDs must not create duplicate entries
    await saveTeamMemoryRulesToRepo(
      repoPath,
      ['tm-rxjs-subscribe-leak', 'tm-explicit-any'],
      [crmBoundary!.id]
    );
    const rulesAfterSecond = loadCustomRules(repoPath);
    expect(rulesAfterSecond.length).toBe(3);

    // Verify approved flag & enabled boundary updated in team-dna.json
    const updatedProfile = await loadTeamMemoryProfile(repoPath);
    expect(
      updatedProfile?.patterns.find((p) => p.id === 'tm-rxjs-subscribe-leak')?.approved
    ).toBe(true);
    expect(updatedProfile?.patterns.find((p) => p.id === 'tm-ng-onpush')?.approved).toBe(false);
    expect(
      updatedProfile?.boundaries.find((b) => b.id === crmBoundary!.id)?.enabled
    ).toBe(true);
  });

  it('matches current PR findings with learned Team Memory patterns & boundaries and attaches PR citations', async () => {
    const repoPath = createTempRepoDir();

    const profile = await learnTeamReviewMemory({
      repoPath,
      githubFetcherOverride: async () => SYNTHETIC_GITHUB_COMMENTS,
    });

    const findings: Finding[] = [
      makeFinding({
        id: 'finding-onpush',
        ruleId: 'ng-missing-onpush',
        category: 'ast',
        filePath: 'src/app/features/orders/new-card.component.ts',
        title: 'Component thiếu ChangeDetectionStrategy.OnPush',
        message: 'Component chưa cấu hình OnPush.',
      }),
      makeFinding({
        id: 'finding-rxjs',
        ruleId: 'ng-rxjs-subscribe-leak',
        category: 'ast',
        severity: 'critical',
        filePath: 'src/app/features/orders/new-card.component.ts',
        title: 'RxJS .subscribe() có nguy cơ Memory Leak',
        message: 'Gọi .subscribe() thiếu takeUntilDestroyed().',
      }),
      makeFinding({
        id: 'finding-boundary',
        ruleId: 'struct-cross-feature-import',
        category: 'structure',
        filePath: 'src/app/features/crm/services/lead.service.ts',
        title: 'Import chéo nội bộ giữa 2 Feature module',
        message: 'File trong features/crm đang import trực tiếp từ features/checkout/cart.service.ts',
      }),
      makeFinding({
        id: 'finding-any',
        ruleId: 'ts-explicit-any-or-ignore',
        category: 'ast',
        filePath: 'src/app/features/billing/mapper.ts',
        title: 'Dùng kiểu any',
        message: 'Tránh dùng explicit any.',
      }),
    ];

    // DESK-C12: Unapproved patterns (approved: false) must NOT attach hints/citations until approved.
    const unapprovedHints = matchFindingsWithTeamMemory(findings, profile);
    expect(unapprovedHints.map((h) => h.findingId)).toEqual(['finding-boundary']);

    // Once patterns are approved, all 4 findings receive accurate Team Memory citations.
    for (const pattern of profile.patterns) {
      pattern.approved = true;
    }
    const hints = matchFindingsWithTeamMemory(findings, profile);
    expect(hints.length).toBe(4);

    const onPushHint = hints.find((h) => h.findingId === 'finding-onpush');
    expect(onPushHint?.historicalPrNumbers).toEqual([325, 312, 284]);
    expect(onPushHint?.citation).toContain('PR #325, #312, #284');
    expect(findings[0].teamMemoryCitation).toBe(onPushHint?.citation);

    const rxjsHint = hints.find((h) => h.findingId === 'finding-rxjs');
    expect(rxjsHint?.historicalPrNumbers).toEqual([318, 299, 284]);
    expect(rxjsHint?.citation).toContain('PR #318, #299, #284');
    expect(findings[1].teamMemoryCitation).toBe(rxjsHint?.citation);

    const boundaryHint = hints.find((h) => h.findingId === 'finding-boundary');
    expect(boundaryHint?.historicalPrNumbers).toEqual([320, 305]);
    expect(boundaryHint?.citation).toContain('PR #320, #305');
    expect(findings[2].teamMemoryCitation).toBe(boundaryHint?.citation);

    const anyHint = hints.find((h) => h.findingId === 'finding-any');
    expect(anyHint?.historicalPrNumbers).toEqual([312, 291]);
    expect(anyHint?.citation).toContain('PR #312, #291');
    expect(findings[3].teamMemoryCitation).toBe(anyHint?.citation);
  });

  it('falls back to Local Git History + repo import analysis when repo has no GitHub remote', async () => {
    const repoPath = createTempRepoDir('prism-local-fallback-');

    // Initialize a real local git repository with NO remote origin
    execFileSync('git', ['init'], { cwd: repoPath });
    execFileSync('git', ['config', 'user.name', 'Lead Local'], { cwd: repoPath });
    execFileSync('git', ['config', 'user.email', 'lead@local.test'], { cwd: repoPath });

    // Create sample Angular source files with cross-feature import, direct HttpClient, missing OnPush, and subscribe leak
    const crmDir = path.join(repoPath, 'src/app/features/crm/components');
    const checkoutDir = path.join(repoPath, 'src/app/features/checkout/services');
    fs.mkdirSync(crmDir, { recursive: true });
    fs.mkdirSync(checkoutDir, { recursive: true });

    fs.writeFileSync(
      path.join(checkoutDir, 'checkout.service.ts'),
      `export class CheckoutService { getTotal(): number { return 0; } }\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(crmDir, 'lead-list.component.ts'),
      [
        `import { Component } from '@angular/core';`,
        `import { HttpClient } from '@angular/common/http';`,
        `import { CheckoutService } from '../../checkout/services/checkout.service';`,
        `@Component({ selector: 'app-lead-list', template: '' })`,
        `export class LeadListComponent {`,
        `  constructor(private http: HttpClient, private checkout: CheckoutService) {}`,
        `  load(payload: any) {`,
        `    this.http.get('/api/leads').subscribe((res: any) => console.log(res));`,
        `  }`,
        `}`,
      ].join('\n'),
      'utf8'
    );

    execFileSync('git', ['add', '.'], { cwd: repoPath });
    execFileSync(
      'git',
      ['commit', '-m', 'fix: add ChangeDetectionStrategy.OnPush and takeUntilDestroyed on crm lead list'],
      { cwd: repoPath }
    );

    const profile = await learnTeamReviewMemory({
      repoPath,
      includeLocalHistoryFallback: true,
    });

    expect(profile.warning).toBeTruthy();
    expect(profile.warning).toContain('Local History Fallback');
    expect(profile.scannedPrCount).toBeGreaterThanOrEqual(1);
    expect(profile.patterns.length).toBeGreaterThan(0);
    expect(profile.boundaries.length).toBeGreaterThan(0);

    // Should detect features/crm -> features/checkout and components -> HttpClient
    expect(
      profile.boundaries.some(
        (b) => b.fromCluster === 'features/crm' && b.forbiddenTarget === 'features/checkout'
      )
    ).toBe(true);
    expect(
      profile.boundaries.some(
        (b) => b.fromCluster === 'components' && b.forbiddenTarget === 'HttpClient'
      )
    ).toBe(true);

    // Persisted cleanly
    expect(fs.existsSync(path.join(repoPath, '.review-rules', 'team-dna.json'))).toBe(true);
  });

  it('rejects filesystem root and nonexistent repo paths', async () => {
    await expect(learnTeamReviewMemory({ repoPath: '/' })).rejects.toThrow(
      /filesystem root/i
    );
    await expect(
      learnTeamReviewMemory({ repoPath: '/tmp/prism-definitely-nonexistent-repo-xyz-99999' })
    ).rejects.toThrow(/does not exist/i);
  });
});

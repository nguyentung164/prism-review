import { describe, expect, it } from 'vitest';
import type { ReviewRun } from '@prism/shared';
import { parseUnifiedDiff } from '../git/diff-parser.js';
import { groupIntoAngularUnits } from '../analyzer/triplet-grouper.js';
import { detectTechStacks, runFullStackAstRules } from '../analyzer/fullstack-rules.js';
import { analyzeFullStackMonorepo, normalizeApiPath } from '../analyzer/fullstack-bridge.js';
import { buildArchitectureGraph } from '../analyzer/architecture-graph.js';
import { buildArchifyBundle } from '../analyzer/archify-engine.js';

function makeAddedFileDiff(filePath: string, code: string): string {
  const lines = code.split('\n');
  return [
    `diff --git a/${filePath} b/${filePath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${filePath}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
  ].join('\n');
}

function makeMinimalRun(overrides: Partial<ReviewRun> = {}): ReviewRun {
  const now = new Date().toISOString();
  const id = overrides.id ?? 'run-fullstack-test';
  return {
    id,
    repoPath: overrides.repoPath ?? '/tmp/mock-monorepo',
    repoName: overrides.repoName ?? 'mock-monorepo',
    pr: overrides.pr ?? {
      id: `pr-${id}`,
      source: 'local-branch',
      title: 'Full-Stack Monorepo Orders Feature',
      author: 'dev',
      baseRef: 'main',
      headRef: 'feat/orders-monorepo',
      additions: 120,
      deletions: 10,
      changedFiles: 5,
      updatedAt: now,
    },
    provider: overrides.provider ?? 'ast-only',
    status: overrides.status ?? 'completed',
    startedAt: now,
    completedAt: now,
    summary: overrides.summary ?? {
      totalFiles: 5,
      noiseFilesCollapsed: 0,
      logicalUnits: 3,
      highRiskUnits: 1,
      totalAdditions: 120,
      totalDeletions: 10,
      healthScore: 80,
      countsByCategory: {
        duplicate: 0,
        structure: 0,
        consistency: 0,
        ast: 0,
        'ai-logic': 0,
        security: 0,
      },
      countsBySeverity: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
      countsByDecision: { pending: 0, accepted: 0, dismissed: 0, 'false-positive': 0 },
    },
    units: overrides.units ?? [],
    clusters: overrides.clusters ?? [],
    findings: overrides.findings ?? [],
    consistencyMetrics: overrides.consistencyMetrics ?? [],
    duplicates: overrides.duplicates ?? [],
    checkpoints: overrides.checkpoints ?? [],
    ...overrides,
  };
}

describe('Feature #6: Full-Stack Monorepo Mode', () => {
  it('detects React / Next.js AST rules with zero false positives on safe code & Angular', () => {
    const rawDiff = [
      // 1. React component with useEffect leak, unsanitized dangerouslySetInnerHTML, index key, and safe counterparts
      makeAddedFileDiff(
        'apps/web/components/BadDashboard.tsx',
        [
          `'use client';`,
          `import React, { useEffect, useState } from 'react';`,
          `import DOMPurify from 'dompurify';`,
          `import fs from 'node:fs';`,
          `import type { Order } from '@prisma/client';`,
          `export function BadDashboard({ items, html }: { items: { id: string; name: string }[]; html: string }) {`,
          `  const [tick, setTick] = useState(0);`,
          `  useEffect(() => {`,
          `    const timer = setInterval(() => setTick((t) => t + 1), 1000);`,
          `    window.addEventListener('resize', () => {});`,
          `  }, []);`,
          `  useEffect(() => {`,
          `    const onResize = () => {};`,
          `    window.addEventListener('resize', onResize);`,
          `    return () => window.removeEventListener('resize', onResize);`,
          `  }, []);`,
          `  return (`,
          `    <div>`,
          `      <div dangerouslySetInnerHTML={{ __html: html }} />`,
          `      <div dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(html) }} />`,
          `      <ul>`,
          `        {items.map((item, idx) => <li key={idx}>{item.name}</li>)}`,
          `        {items.map((item, idx) => <li key={item.id}>{idx}: {item.name}</li>)}`,
          `      </ul>`,
          `      {/* prism-ignore-next-line react-dangerously-set-innerhtml */}`,
          `      <span dangerouslySetInnerHTML={{ __html: html }} />`,
          `    </div>`,
          `  );`,
          `}`,
        ].join('\n'),
      ),
      // 2. Next.js Server Component calling useState & window without 'use client'
      makeAddedFileDiff(
        'apps/web/app/orders/page.tsx',
        [
          `import { useState } from 'react';`,
          `export default function OrdersServerPage() {`,
          `  const [open, setOpen] = useState(false);`,
          `  const width = window.innerWidth;`,
          `  return <section>{open ? width : 0}</section>;`,
          `}`,
        ].join('\n'),
      ),
      // 3. File suppressed with /* prism-ignore-file */
      makeAddedFileDiff(
        'apps/web/components/IgnoredWidget.tsx',
        [
          `/* prism-ignore-file */`,
          `import React from 'react';`,
          `export const IgnoredWidget = ({ html }: { html: string }) => <div dangerouslySetInnerHTML={{ __html: html }} />;`,
        ].join('\n'),
      ),
      // 4. Angular component (must NEVER trigger React/Next.js or NestJS rules)
      makeAddedFileDiff(
        'apps/portal/src/app/orders/order-list.component.ts',
        [
          `import { Component } from '@angular/core';`,
          `@Component({ selector: 'app-order-list', template: '' })`,
          `export class OrderListComponent {`,
          `  async loadAll(repo: any, ids: string[]) {`,
          `    for (const id of ids) { await repo.findOne(id); }`,
          `  }`,
          `}`,
        ].join('\n'),
      ),
    ].join('\n');

    const files = parseUnifiedDiff(rawDiff);
    const unitIdByFile = new Map(files.map((f) => [f.path, `unit-${f.path}`]));
    const findings = runFullStackAstRules(files, 'run-react', unitIdByFile);

    const byRule = (ruleId: string) => findings.filter((f) => f.ruleId === ruleId);

    // react-useeffect-missing-cleanup: only first useEffect (missing cleanup), NOT second (has return cleanup)
    const effectFindings = byRule('react-useeffect-missing-cleanup');
    expect(effectFindings).toHaveLength(1);
    expect(effectFindings[0].severity).toBe('high');
    expect(effectFindings[0].filePath).toBe('apps/web/components/BadDashboard.tsx');

    // react-dangerously-set-innerhtml: only line 19 (unsanitized), NOT DOMPurify (line 20), NOT ignored line 26, NOT IgnoredWidget
    const xssFindings = byRule('react-dangerously-set-innerhtml');
    expect(xssFindings).toHaveLength(1);
    expect(xssFindings[0].severity).toBe('critical');
    expect(xssFindings[0].category).toBe('security');
    expect(xssFindings[0].line).toBe(19);

    // react-index-as-key: only line 22 (key={idx}), NOT line 23 (key={item.id})
    const keyFindings = byRule('react-index-as-key');
    expect(keyFindings).toHaveLength(1);
    expect(keyFindings[0].severity).toBe('medium');
    expect(keyFindings[0].line).toBe(22);

    // nextjs-client-server-boundary:
    // - BadDashboard.tsx line 4 (`import fs from 'node:fs'`), NOT line 5 (`import type` from @prisma/client)
    // - apps/web/app/orders/page.tsx line 3 (`useState`) and line 4 (`window`)
    const boundaryFindings = byRule('nextjs-client-server-boundary');
    expect(boundaryFindings.some((f) => f.filePath === 'apps/web/components/BadDashboard.tsx' && f.line === 4)).toBe(true);
    expect(boundaryFindings.some((f) => f.filePath === 'apps/web/components/BadDashboard.tsx' && f.line === 5)).toBe(false);
    expect(boundaryFindings.some((f) => f.filePath === 'apps/web/app/orders/page.tsx' && f.line === 3)).toBe(true);
    expect(boundaryFindings.some((f) => f.filePath === 'apps/web/app/orders/page.tsx' && f.line === 4)).toBe(true);

    // Zero findings on Angular file and prism-ignore-file
    expect(findings.some((f) => f.filePath.includes('order-list.component.ts'))).toBe(false);
    expect(findings.some((f) => f.filePath.includes('IgnoredWidget.tsx'))).toBe(false);
  });

  it('detects NestJS / Backend AST rules (missing @UseGuards, raw SQL, N+1 loop, unvalidated @Body)', () => {
    const rawDiff = [
      makeAddedFileDiff(
        'apps/api/src/orders/orders.controller.ts',
        [
          `import { Body, Controller, Delete, Get, Param, Post, UseGuards } from '@nestjs/common';`,
          `import { CreateOrderDto } from './orders.dto';`,
          `@Controller('api/orders')`,
          `export class OrdersController {`,
          `  @Get(':id')`,
          `  findOne(@Param('id') id: string) { return { id }; }`,
          `  @Delete(':id')`,
          `  remove(@Param('id') id: string) { return { deleted: id }; }`,
          `  @Post()`,
          `  @UseGuards(JwtAuthGuard)`,
          `  create(@Body() dto: CreateOrderDto) { return dto; }`,
          `  @Post('unsafe')`,
          `  @UseGuards(JwtAuthGuard)`,
          `  createUnsafe(@Body() payload: any) { return payload; }`,
          `}`,
        ].join('\n'),
      ),
      makeAddedFileDiff(
        'apps/api/src/auth/auth.controller.ts',
        [
          `import { Body, Controller, Post } from '@nestjs/common';`,
          `class LoginDto { email!: string; }`,
          `@Controller('auth')`,
          `export class AuthController {`,
          `  @Post('login')`,
          `  login(@Body() dto: LoginDto) { return dto; }`,
          `}`,
        ].join('\n'),
      ),
      makeAddedFileDiff(
        'apps/api/src/orders/orders.service.ts',
        [
          `import { Injectable } from '@nestjs/common';`,
          `@Injectable()`,
          `export class OrdersService {`,
          `  constructor(private readonly ordersRepo: any, private readonly prisma: any) {}`,
          `  async findUnsafe(id: string) {`,
          `    await this.ordersRepo.query(\`SELECT * FROM orders WHERE id = '\${id}'\`);`,
          `    await this.prisma.$queryRawUnsafe(\`SELECT * FROM orders WHERE id = \${id}\`);`,
          `    await this.ordersRepo.query('SELECT * FROM orders WHERE id = $1', [id]);`,
          `    await this.prisma.$queryRaw\`SELECT * FROM orders WHERE id = \${id}\`;`,
          `  }`,
          `  async hydrateOrders(ids: string[]) {`,
          `    const out = [];`,
          `    for (const id of ids) {`,
          `      out.push(await this.ordersRepo.findOne({ where: { id } }));`,
          `    }`,
          `    return out;`,
          `  }`,
          `}`,
        ].join('\n'),
      ),
    ].join('\n');

    const files = parseUnifiedDiff(rawDiff);
    const unitIdByFile = new Map(files.map((f) => [f.path, `unit-${f.path}`]));
    const findings = runFullStackAstRules(files, 'run-nest', unitIdByFile);

    // 1. nestjs-missing-auth-guard: flags @Delete(':id') on OrdersController, NOT @Get, NOT @UseGuards @Post, NOT AuthController
    const guardFindings = findings.filter((f) => f.ruleId === 'nestjs-missing-auth-guard');
    expect(guardFindings).toHaveLength(1);
    expect(guardFindings[0].severity).toBe('critical');
    expect(guardFindings[0].category).toBe('security');
    expect(guardFindings[0].filePath).toBe('apps/api/src/orders/orders.controller.ts');
    expect(guardFindings[0].line).toBe(7);

    // 2. nestjs-unvalidated-body: flags `@Body() payload: any` (line 14), NOT `@Body() dto: CreateOrderDto`
    const bodyFindings = findings.filter((f) => f.ruleId === 'nestjs-unvalidated-body');
    expect(bodyFindings).toHaveLength(1);
    expect(bodyFindings[0].severity).toBe('medium');
    expect(bodyFindings[0].line).toBe(14);

    // 3. nestjs-raw-sql-interpolation: flags lines 6 & 7, NOT parameterized line 8 or tagged template line 9
    const sqlFindings = findings.filter((f) => f.ruleId === 'nestjs-raw-sql-interpolation');
    expect(sqlFindings).toHaveLength(2);
    expect(sqlFindings.every((f) => f.severity === 'critical' && f.category === 'security')).toBe(true);
    expect(sqlFindings.map((f) => f.line).sort((a, b) => a - b)).toEqual([6, 7]);

    // 4. nestjs-n-plus-one-loop: flags `await this.ordersRepo.findOne(...)` inside `for` loop (line 14)
    const nPlusOneFindings = findings.filter((f) => f.ruleId === 'nestjs-n-plus-one-loop');
    expect(nPlusOneFindings).toHaveLength(1);
    expect(nPlusOneFindings[0].severity).toBe('high');
    expect(nPlusOneFindings[0].line).toBe(14);
  });

  it('groups React/Next.js triplets and NestJS modules cleanly in triplet-grouper', () => {
    const rawDiff = [
      makeAddedFileDiff(
        'apps/web/components/OrderCard.tsx',
        `export function OrderCard() { return <div />; }`,
      ),
      makeAddedFileDiff(
        'apps/web/components/OrderCard.module.css',
        `.card { display: flex; }`,
      ),
      makeAddedFileDiff(
        'apps/web/components/OrderCard.test.tsx',
        `test('renders', () => {});`,
      ),
      makeAddedFileDiff(
        'apps/web/components/useOrderCard.ts',
        `export function useOrderCard() { return {}; }`,
      ),
      makeAddedFileDiff(
        'apps/api/src/orders/orders.controller.ts',
        `import { Controller } from '@nestjs/common';\n@Controller('orders')\nexport class OrdersController {}`,
      ),
      makeAddedFileDiff(
        'apps/api/src/orders/orders.service.ts',
        `import { Injectable } from '@nestjs/common';\n@Injectable()\nexport class OrdersService {}`,
      ),
      makeAddedFileDiff(
        'apps/api/src/orders/orders.dto.ts',
        `export class OrderResponseDto { status!: string; }`,
      ),
      makeAddedFileDiff(
        'apps/api/src/orders/orders.module.ts',
        `import { Module } from '@nestjs/common';\n@Module({})\nexport class OrdersModule {}`,
      ),
    ].join('\n');

    const files = parseUnifiedDiff(rawDiff);
    const { units } = groupIntoAngularUnits(files);

    expect(units).toHaveLength(2);

    const reactUnit = units.find((u) => u.name === 'OrderCard');
    expect(reactUnit).toBeDefined();
    expect(reactUnit?.kind).toBe('component-triplet');
    expect(reactUnit?.readingChapter).toBe('ui-components');
    expect(reactUnit?.files).toHaveLength(4);

    const nestUnit = units.find((u) => u.name === 'OrdersController');
    expect(nestUnit).toBeDefined();
    expect(nestUnit?.kind).toBe('service');
    expect(nestUnit?.readingChapter).toBe('core-services');
    expect(nestUnit?.files).toHaveLength(4);
  });

  it('detects FE<->BE DTO drift & method mismatch in Full-Stack Monorepo PR and wires Archify Graph & Sequence bridges', () => {
    expect(normalizeApiPath('/api/v1/orders/:id')).toBe('/orders/:param');
    expect(normalizeApiPath('/api/orders/${orderId}?expand=true')).toBe('/orders/:param');

    const rawDiff = [
      // Next.js frontend calling POST /api/orders expecting { totalPrice, status }
      makeAddedFileDiff(
        'apps/web/app/orders/OrderCheckout.tsx',
        [
          `'use client';`,
          `import React from 'react';`,
          `interface OrderResponse {`,
          `  totalPrice: number;`,
          `  status: string;`,
          `}`,
          `export function OrderCheckout() {`,
          `  async function submitOrder(payload: { items: string[] }): Promise<OrderResponse> {`,
          `    const res = await fetch('/api/orders', {`,
          `      method: 'POST',`,
          `      body: JSON.stringify(payload),`,
          `    });`,
          `    const data: OrderResponse = await res.json();`,
          `    return data;`,
          `  }`,
          `  return <button onClick={() => submitOrder({ items: ['a'] })}>Checkout</button>;`,
          `}`,
        ].join('\n'),
      ),
      // Angular frontend calling PUT /api/v1/orders/${id} (method mismatch vs @Patch) and GET /api/orders (matched)
      makeAddedFileDiff(
        'apps/portal/src/app/orders/order-api.service.ts',
        [
          `import { Injectable } from '@angular/core';`,
          `import { HttpClient } from '@angular/common/http';`,
          `interface OrderSummary {`,
          `  grandTotal: number;`,
          `  status: string;`,
          `}`,
          `@Injectable({ providedIn: 'root' })`,
          `export class OrderApiService {`,
          `  constructor(private http: HttpClient) {}`,
          `  listOrders() {`,
          `    return this.http.get<OrderSummary[]>('/api/orders');`,
          `  }`,
          `  updateOrder(id: string, body: unknown) {`,
          `    return this.http.put<OrderSummary>(\`/api/v1/orders/\${id}\`, body);`,
          `  }`,
          `}`,
        ].join('\n'),
      ),
      // NestJS backend DTOs
      makeAddedFileDiff(
        'apps/api/src/orders/orders.dto.ts',
        [
          `export class CreateOrderDto {`,
          `  items!: string[];`,
          `}`,
          `export class OrderResponseDto {`,
          `  grandTotal!: number;`,
          `  status!: string;`,
          `}`,
        ].join('\n'),
      ),
      // NestJS OrdersController returning OrderResponseDto { grandTotal, status }
      makeAddedFileDiff(
        'apps/api/src/orders/orders.controller.ts',
        [
          `import { Body, Controller, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';`,
          `import { CreateOrderDto, OrderResponseDto } from './orders.dto';`,
          `@Controller('api/orders')`,
          `@UseGuards(JwtAuthGuard)`,
          `export class OrdersController {`,
          `  @Get()`,
          `  list(): Promise<OrderResponseDto[]> {`,
          `    return Promise.resolve([]);`,
          `  }`,
          `  @Post()`,
          `  create(@Body() dto: CreateOrderDto): Promise<OrderResponseDto> {`,
          `    return Promise.resolve({ grandTotal: 100, status: 'PENDING' });`,
          `  }`,
          `  @Patch(':id')`,
          `  update(@Param('id') id: string): Promise<OrderResponseDto> {`,
          `    return Promise.resolve({ grandTotal: 100, status: 'PAID' });`,
          `  }`,
          `}`,
        ].join('\n'),
      ),
    ].join('\n');

    const files = parseUnifiedDiff(rawDiff);
    const stackInfo = detectTechStacks(files);
    expect(stackInfo.isMonorepo).toBe(true);
    expect(stackInfo.detectedStacks).toContain('nextjs');
    expect(stackInfo.detectedStacks).toContain('angular');
    expect(stackInfo.detectedStacks).toContain('nestjs');

    const { units, clusters } = groupIntoAngularUnits(files);
    const unitIdByFile = new Map<string, string>();
    for (const u of units) {
      for (const f of u.files) {
        unitIdByFile.set(f.path, u.id);
      }
    }

    const { report, contractFindings } = analyzeFullStackMonorepo(files, 'run-mono', unitIdByFile);
    expect(report.isMonorepo).toBe(true);
    expect(report.endpoints).toHaveLength(3);
    expect(report.frontendCalls).toHaveLength(3);
    expect(report.bridges).toHaveLength(3);
    expect(report.contractDriftCount).toBe(2);

    // DTO Drift: Next.js POST /orders expects `totalPrice`, backend returns `{ grandTotal, status }`
    const dtoDriftBridge = report.bridges.find(
      (b) => b.method === 'POST' && b.path === '/orders',
    );
    expect(dtoDriftBridge?.status).toBe('dto-drift');
    expect(dtoDriftBridge?.severity).toBe('high');
    expect(dtoDriftBridge?.driftDetails.join(' ')).toContain('totalPrice');

    // Method Mismatch: Angular PUT /orders/:param vs NestJS @Patch(':id')
    const methodMismatchBridge = report.bridges.find(
      (b) => b.method === 'PUT' && b.path === '/orders/:param',
    );
    expect(methodMismatchBridge?.status).toBe('method-mismatch');
    expect(methodMismatchBridge?.severity).toBe('critical');

    // Matched: Angular GET /orders matches NestJS @Get() with aligned { grandTotal, status }
    const matchedBridge = report.bridges.find(
      (b) => b.method === 'GET' && b.path === '/orders',
    );
    expect(matchedBridge?.status).toBe('matched');

    // Contract findings generated for both dto-drift and method-mismatch
    expect(contractFindings).toHaveLength(2);
    expect(contractFindings.every((f) => f.ruleId === 'fullstack-api-contract-drift')).toBe(true);

    // Architecture Graph: stackLayer + FE->BE API contract bridge edges + ALL math invariants intact!
    const run = makeMinimalRun({
      units,
      clusters,
      findings: contractFindings,
      fullstackReport: report,
    });
    const graph = buildArchitectureGraph(run);

    // Mathematical graph invariants
    expect(graph.stats.prNodeCount + graph.stats.externalImpactCount).toBe(graph.nodes.length);
    expect(
      graph.stats.importEdgeCount +
        graph.stats.circularEdgeCount +
        graph.stats.blastRadiusEdgeCount +
        graph.stats.crossFeatureEdgeCount,
    ).toBe(graph.edges.length);

    // Node stackLayer annotations
    const nextNode = graph.nodes.find((n) => n.filePath.includes('OrderCheckout.tsx'));
    const angularNode = graph.nodes.find((n) => n.filePath.includes('order-api.service.ts'));
    const nestNode = graph.nodes.find((n) => n.filePath.includes('orders.controller.ts'));
    expect(nextNode?.stackLayer).toBe('react-nextjs');
    expect(angularNode?.stackLayer).toBe('angular');
    expect(nestNode?.stackLayer).toBe('nestjs-api');

    // Bridge edges connecting Next.js -> NestJS and Angular -> NestJS
    const nextToNestEdge = graph.edges.find(
      (e) => e.source === nextNode?.id && e.target === nestNode?.id,
    );
    expect(nextToNestEdge).toBeDefined();
    expect(nextToNestEdge?.isApiContractBridge).toBe(true);
    expect(nextToNestEdge?.contractDrift).toBe(true);
    expect(nextToNestEdge?.label).toContain('POST /orders');

    const angularToNestEdge = graph.edges.find(
      (e) => e.source === angularNode?.id && e.target === nestNode?.id,
    );
    expect(angularToNestEdge).toBeDefined();
    expect(angularToNestEdge?.isApiContractBridge).toBe(true);
    expect(angularToNestEdge?.contractDrift).toBe(true);

    // Archify Bundle: Sequence diagram & Before/After show FE<->BE API contract steps
    const bundle = buildArchifyBundle({ ...run, architectureGraph: graph });
    const bridgeSteps = bundle.sequence.steps.filter(
      (s) => s.label.includes('/orders'),
    );
    expect(bridgeSteps.length).toBeGreaterThanOrEqual(2);
    expect(bridgeSteps.some((s) => s.kind === 'broken' && s.label.includes('POST /orders'))).toBe(true);
    expect(bridgeSteps.some((s) => s.kind === 'http' && s.label.includes('GET /orders'))).toBe(true);

    const checkoutBa = bundle.beforeAfter.items.find((i) =>
      i.filePath.includes('OrderCheckout.tsx'),
    );
    expect(checkoutBa?.afterSummary).toContain('FE↔BE DTO Drift');
  });
});

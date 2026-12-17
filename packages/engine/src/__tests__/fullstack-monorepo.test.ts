import { describe, expect, it } from 'vitest';
import { parseUnifiedDiff } from '../git/diff-parser.js';
import { groupIntoAngularUnits } from '../analyzer/triplet-grouper.js';
import { detectTechStacks, runFullStackAstRules } from '../analyzer/fullstack-rules.js';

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
});

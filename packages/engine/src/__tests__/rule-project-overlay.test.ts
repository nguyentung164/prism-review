import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ruleProgram } from '../analyzer/compiler-check.js';
import { createRuleProject } from '../analyzer/rule-project.js';

describe('Repository-aware rule verification', () => {
  it('selects a common nested config and refuses to mix different packages', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'prism-packages-'));
    try {
      const units = ['one', 'two'].map(name => {
        mkdirSync(path.join(root, name));
        writeFileSync(path.join(root, name, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}');
        writeFileSync(path.join(root, name, 'index.ts'), 'export const n = 1;');
        return {files: [{path: name + '/index.ts', newContent: 'export const n = 1;'}]};
      }) as Parameters<typeof ruleProgram>[1];
      expect(ruleProgram(root, units.slice(0, 1))?.getCompilerOptions().strict).toBe(true);
      expect(ruleProgram(root, units)).toBeUndefined();
    } finally {
      rmSync(root, {recursive:true, force:true});
    }
  });
  it('checks untouched dependencies, path aliases and consumers of re-exports', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'prism-rule-overlay-'));
    try {
      const write = (file: string, text: string) => writeFileSync(path.join(root, file), text);
      write('tsconfig.json', JSON.stringify({ compilerOptions: {
        target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler',
        paths: { '@api': ['./api.ts'] }, strict: true
      }}));
      write('api.ts', 'export declare function old(n:number):number; export declare function changed(n:number):string; export declare function valid(n:number):number; export declare function wrong(s:string):number;');
      write('main.ts', 'export const value = 1;');
      write('barrel.ts', "export {value} from './main';");
      write('consumer.ts', "import { value } from './barrel'; const result: number = value;");
      const text = "import {old, changed, valid, wrong} from '@api'; export const value = old(1);";
      const program = ruleProgram(root, []);
      expect(program?.getSourceFile(path.join(root, 'consumer.ts'))).toBeDefined();
      const project = createRuleProject([{ path: 'main.ts', newContent: text }], { root, load: () => program });
      const verify = (fix: string) => project.verify('main.ts', text.indexOf('old(1)'), text.length - 1, fix);
      expect(verify('wrong(1)')).toBe(false);
      expect(verify('changed(1)')).toBe(false);
      expect(verify('valid(1)')).toBe(true);
      project.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('rejects reordered, lost or duplicated evaluations and trailing statements', () => {
    const original = 'old(next(), id++)';
    const text = 'declare function log(...xs: any[]):void; declare function next():number; let id=0; ' + original;
    const project = createRuleProject([{ path: 'main.ts', newContent: text }]);
    const check = (fix: string) => project.verify('main.ts', text.indexOf(original), text.length, fix);
    for (const candidate of ['log(id++,next())', 'log(next())', 'log(next(),id++,id++)', 'log(next(),id++); next()']) {
      expect(check(candidate)).toBe(false);
    }
    expect(check('log(next(), id++)')).toBe(true);
    project.dispose();
  });
});

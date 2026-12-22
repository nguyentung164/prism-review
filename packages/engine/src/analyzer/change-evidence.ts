import { createHash } from 'node:crypto';
import { checkExamples } from './function-example.js';
import { traceNullableOrigins } from './nullable-origin.js';
import ts from 'typescript';
import type { Finding, ParsedFileDiff, ReviewRule } from '@prism/shared';
import { matchesRuleGlobs } from '../rules/loader.js';
import { getOrParseSourceFile } from './repo-dna.js';

export interface FlowDiagnostic {
  filePath: string;
  column?: number;
  traced?: boolean;
  code: string;
  message: string;
  line: number;
}

const nullable = new Set(['TS18047', 'TS18048', 'TS18049', 'TS2531', 'TS2532', 'TS2533', 'TS2721', 'TS2722', 'TS2723']);

/** Pair only equal-size replacement runs. A changed operand makes the comparison ambiguous. */
function guardEdits(file: ParsedFileDiff) {
  const edits = new Map<number, { before: string; after: string }>();
  for (const hunk of file.hunks) {
    let removed: string[] = [];
    let added: typeof hunk.lines = [];
    const flush = () => {
      if (removed.length === added.length) {
        added.forEach((line, i) => {
          if (line.newLineNumber && /&&|\|\|/.test(line.content)) {
            edits.set(line.newLineNumber, { before: removed[i], after: line.content });
          }
        });
      }
      removed = [];
      added = [];
    };
    for (const line of hunk.lines) {
      if (line.type === 'context') flush();
      else if (line.type === 'del') removed.push(line.content);
      else added.push(line);
    }
    flush();
  }
  return edits;
}

export function withNullableOrigins(root: string, files: ParsedFileDiff[], program: ts.Program | undefined, diagnostics: FlowDiagnostic[]) {
  const flows = diagnostics.filter(d => nullable.has(d.code));
  if (program && flows.length) flows.push(...traceNullableOrigins(root, program, files, flows));
  return flows;
}

export function reviewChanges(
  files: ParsedFileDiff[], rules: ReviewRule[], diagnostics: FlowDiagnostic[],
  runId: string, units: Map<string, string>, cache?: Map<string, ts.SourceFile>
): Finding[] {
  const result: Finding[] = [];
  const byPath = new Map<string, FlowDiagnostic[]>();
  for (const diag of diagnostics) {
    if (!nullable.has(diag.code)) continue;
    const list = byPath.get(diag.filePath) ?? [];
    list.push(diag);
    byPath.set(diag.filePath, list);
  }
  for (const file of files) {
    if (file.isNoise || file.isBinary || file.status === 'deleted' || !file.newContent) continue;
    const active = (id: string) => rules.find(r => r.id === id && r.enabled &&
      matchesRuleGlobs(file.path, r.globs, r.excludeGlobs));
    const flow = active('ts-nullable-flow');
    const guard = active('ts-guard-change');
    const examples = active('ts-example-regression');
    if (!guard && !flow && !examples) continue;
    const changed = new Map<number, string>();
    for (const [index, hunk] of file.hunks.entries()) {
      if (file.formatOnlyHunkIndices?.includes(index)) continue;
      for (const line of hunk.lines) {
        if (line.type === 'add' && line.newLineNumber) changed.set(line.newLineNumber, line.content);
      }
    }
    const emit = (rule: ReviewRule, line: number, title: string, message: string, suggestion: string) => {
      const evidence = changed.get(line)?.trim();
      if (!evidence || file.movedBlocks?.some(b => b.similarity === 1 && b.newStartLine <= line && line <= b.newEndLine)) return;
      result.push({
        id: rule.id + '-' + runId + '-' + file.path + '-' + line + (rule.id === 'ts-nullable-flow' ? '-' + createHash('sha256').update(message).digest('hex').slice(0,12) : ''),
        runId, unitId: units.get(file.path) ?? 'ungrouped', filePath: file.path, line, side: 'RIGHT',
        source: 'ast-100', ruleEngine: 'ast-builtin', ruleId: rule.id, ruleName: rule.name,
        title, message, suggestion, category: rule.category, severity: rule.severity,
        codeSnippet: evidence, evidenceQuote: evidence, evidenceOrigin: 'added',
        shadow: rule.mode === 'shadow', decision: 'pending', verified: true, confidence: 1
      });
    };
    if (examples) for (const proof of checkExamples(file)) {
      const count = result.length;
      emit(examples, proof.line, examples.name,
        'Ví dụ cũ cho kết quả ' + JSON.stringify(proof.expected) + ', hàm mới trả về ' + JSON.stringify(proof.actual) + '.',
        'Chạy lại test và kiểm tra ví dụ có còn đúng với yêu cầu hiện tại.');
      if (result.length > count) {
        result[count].contractQuote = proof.comment;
        result[count].conditionTest = proof.test;
      }
    }
    if (flow) {
      for (const d of byPath.get(file.path) ?? []) {
        emit(flow, d.line, d.traced ? 'Giá trị rỗng làm lỗi nơi gọi' : 'Truy cập giá trị có thể là null hoặc undefined',
          d.code + ' · ' + d.message,
          'Kiểm tra nhánh thiếu dữ liệu trước khi truy cập và thêm test cho giá trị rỗng.');
      }
    }
    if (!guard || !file.deletions || file.newContent.length > 1024 * 1024) continue;
    const edits = guardEdits(file);
    if (!edits.size) continue;
    const sf = getOrParseSourceFile(file.path, file.newContent, cache);
    const visit = (node: ts.Node) => {
      if (ts.isIfStatement(node) || ts.isConditionalExpression(node)) {
        let expr = ts.isIfStatement(node) ? node.expression : node.condition;
        while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
        if (ts.isBinaryExpression(expr)) {
          const token = expr.operatorToken;
          const op = token.getText(sf);
          const { line, character } = sf.getLineAndCharacterOfPosition(token.getStart(sf));
          const edit = edits.get(line + 1);
          if (edit && (op === '&&' || op === '||')) {
            const old = op === '&&' ? '||' : '&&';
            const reconstructed = edit.after.slice(0, character) + old + edit.after.slice(character + 2);
            if (reconstructed.trim() === edit.before.trim()) {
              emit(guard, line + 1, 'Điều kiện đổi từ ' + old + ' sang ' + op,
                'Khi hai vế có giá trị truthy khác nhau, nhánh được chọn có thể thay đổi. ' +
                'Điều kiện mới: ' + expr.getText(sf).slice(0, 220),
                'Kiểm tra hai trường hợp chỉ vế trái đúng và chỉ vế phải đúng. Xác nhận nhánh mong đợi theo nghiệp vụ.');
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return result;
}

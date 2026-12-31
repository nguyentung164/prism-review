import { ArrowUpRight } from 'lucide-react';
import type { ReviewRun } from '@prism/shared';
import {
  getMergeIssueDiagnostics,
  getSavedCompilerErrorCount,
  type MergeIssueDiagnostic
} from '../utils/mergeIssueDetails';

export function PrMergeDiagnostics({
  run,
  checkId,
  onOpenLocation
}: {
  run: ReviewRun;
  checkId: string;
  onOpenLocation: (diagnostic: MergeIssueDiagnostic) => void;
}) {
  const compiler = run.compilerCheck;
  const compilerTest = checkId === 'compiler-tests';
  const isCompiler = compilerTest || checkId === 'compiler-broken';
  const diagnostics = getMergeIssueDiagnostics(run, checkId);
  const storedCount = getSavedCompilerErrorCount(run, checkId);
  if (!isCompiler && !diagnostics.length) return null;

  const displayedCount = 3;
  const renderDiagnostic = ({ filePath, line, column, code, message }: MergeIssueDiagnostic) => {
    const position = line > 0 ? `:${line}${column ? `:${column}` : ''}` : '';
    return (
      <li key={JSON.stringify([filePath, line, column, code, message])}>
        <button
          type="button"
          onClick={() => onOpenLocation({ filePath, line, column, code, message })}
          className="group flex w-full items-start gap-2.5 rounded-lg bg-[var(--bg-canvas)]/65 px-3 py-2 text-left text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-violet-500"
        >
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              {code && <span className="font-mono text-[10px] font-semibold text-violet-700 dark:text-violet-300">{code}</span>}
              <span className="min-w-0 font-mono text-[10.5px] text-[var(--text-secondary)] [overflow-wrap:anywhere]">
                {filePath}{position}
              </span>
            </span>
            <span className="mt-0.5 block text-xs leading-relaxed whitespace-pre-line [overflow-wrap:anywhere]">{message}</span>
          </span>
          <ArrowUpRight aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] group-hover:text-[var(--text-primary)]" />
        </button>
      </li>
    );
  };

  return (
    <div className="mt-2 space-y-1.5">
      {checkId === 'compiler-broken' && compiler?.error && (
        <p className="rounded-lg bg-[var(--bg-canvas)]/65 px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap text-[var(--text-primary)] [overflow-wrap:anywhere]">
          {compiler.error}
        </p>
      )}
      {diagnostics.length > 0 && (
        <ul className="space-y-1">{diagnostics.slice(0, displayedCount).map(renderDiagnostic)}</ul>
      )}
      {diagnostics.length > displayedCount && (
        <details>
          <summary className="w-fit cursor-pointer rounded-md px-1.5 py-1 font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]">
            Xem thêm {diagnostics.length - displayedCount} lỗi
          </summary>
          <ul className="mt-1 space-y-1">{diagnostics.slice(displayedCount).map(renderDiagnostic)}</ul>
        </details>
      )}
      {storedCount !== undefined && diagnostics.length < storedCount && (
        <p className="px-1 text-[11px] text-[var(--text-secondary)]">
          {diagnostics.length ? `Lượt review này chỉ lưu chi tiết ${diagnostics.length} lỗi.` : 'Lượt review này chỉ lưu số lượng lỗi.'}
          {' '}Chạy lại review để lấy đầy đủ thông báo biên dịch.
        </p>
      )}
    </div>
  );
}

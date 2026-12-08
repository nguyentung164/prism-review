import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Code2,
  Copy,
  ExternalLink,
  Loader2,
  X
} from 'lucide-react';
import type { FileSliceResponse } from '@prism/shared';
import { apiClient, openExternalUrl } from '../api/client';
import { fileBasename } from '../utils/format';
import { detectLanguage, tokenizeLine } from '../utils/syntax';

interface CodePeekModalProps {
  open: boolean;
  repoPath: string;
  runId?: string;
  headRef?: string;
  filePath: string | null;
  line: number;
  title?: string;
  subtitle?: string;
  onClose: () => void;
  onCopySuccess: (label: string) => void;
  onOpenInEditor?: (filePath: string, line?: number) => void;
  editorLabel?: string;
}

export const CodePeekModal: React.FC<CodePeekModalProps> = React.memo(
  ({
    open,
    repoPath,
    runId,
    headRef,
    filePath,
    line,
    title,
    subtitle,
    onClose,
    onCopySuccess,
    onOpenInEditor,
    editorLabel
  }) => {
    const [slice, setSlice] = useState<FileSliceResponse | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const highlightRowRef = useRef<HTMLDivElement | null>(null);

    useEffect(() => {
      if (!open || !filePath) return;
      if (!repoPath.trim()) {
        setLoading(false);
        setSlice(null);
        setError('Chưa chọn repository nên không thể đọc nội dung file.');
        return;
      }
      let cancelled = false;
      setLoading(true);
      setError(null);
      setSlice(null);

      void apiClient
        .getFileSlice(repoPath, filePath, Math.max(1, line), 15, { runId, headRef })
        .then((res) => {
          if (!cancelled) setSlice(res);
        })
        .catch((err) => {
          if (!cancelled) {
            setError(
              err instanceof Error ? err.message : 'Không thể đọc đoạn code từ repository'
            );
          }
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });

      return () => {
        cancelled = true;
      };
    }, [open, repoPath, runId, headRef, filePath, line]);

    useEffect(() => {
      if (!open || !slice) return;
      const raf = window.requestAnimationFrame(() => {
        highlightRowRef.current?.scrollIntoView({ block: 'center', behavior: 'instant' });
      });
      return () => window.cancelAnimationFrame(raf);
    }, [open, slice]);

    const tokenizedLines = useMemo(() => {
      if (!slice) return [];
      const lang = detectLanguage(slice.filePath);
      return slice.lines.map((l) => ({
        ...l,
        tokens: tokenizeLine(l.content, lang)
      }));
    }, [slice]);

    if (!open || !filePath) return null;

    const displayLine = slice?.highlightLine ?? Math.max(1, line || 1);
    const resolvedEditorLabel = editorLabel || 'VS Code';

    const handleOpenInEditor = () => {
      const targetLine = displayLine;
      if (onOpenInEditor) {
        onOpenInEditor(filePath, targetLine);
        return;
      }
      const targetPath = slice?.absolutePath || filePath;
      const normalized = targetPath.startsWith('/') ? targetPath : `/${targetPath}`;
      const encoded = encodeURI(normalized).replace(/#/g, '%23').replace(/\?/g, '%3F');
      void openExternalUrl(`vscode://file${encoded}:${targetLine}`);
    };

    const handleCopyPath = async () => {
      const text = `${filePath}:${displayLine}`;
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
          onCopySuccess('Đã copy đường dẫn file');
          return;
        }
      } catch {
        // Fallback below
      }
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        if (ok) {
          onCopySuccess('Đã copy đường dẫn file');
        }
      } catch {
        // Clipboard unavailable
      }
    };

    return (
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
        onClick={onClose}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Xem nhanh ${fileBasename(filePath)}:${displayLine}`}
          className="prism-modal animate-fade-slide-up flex max-h-[82vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Header */}
          <div className="flex items-center justify-between gap-3 bg-[var(--bg-elevated)]/65 px-4 py-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-violet-500/15 text-violet-700 dark:text-violet-300">
                <Code2 className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="truncate font-mono text-xs font-semibold text-[var(--text-primary)]">
                    {fileBasename(filePath)}:{displayLine}
                  </span>
                  {title && (
                    <span className="shrink-0 rounded-md bg-violet-500/14 px-1.5 py-0.5 text-[10px] font-medium text-violet-700 dark:text-violet-300">
                      {title}
                    </span>
                  )}
                </div>
                <div className="truncate font-mono text-[10px] text-[var(--text-muted)]" title={filePath}>
                  {subtitle ? `${subtitle} · ` : ''}
                  {filePath}
                </div>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={handleCopyPath}
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface-2)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] hover:brightness-105"
                title="Copy đường dẫn tương đối"
              >
                <Copy className="h-3 w-3" />
                Copy path
              </button>
              <button
                type="button"
                onClick={handleOpenInEditor}
                disabled={!onOpenInEditor && !slice && loading}
                className="inline-flex items-center gap-1 rounded-lg bg-sky-500/14 px-2.5 py-1.5 text-[11px] font-semibold text-sky-700 transition-colors hover:bg-sky-500/22 disabled:opacity-50 dark:text-sky-300"
                title={`Mở vị trí này trong ${resolvedEditorLabel}`}
              >
                <ExternalLink className="h-3 w-3" />
                Mở trong {resolvedEditorLabel}
              </button>
              <button
                type="button"
                onClick={onClose}
                aria-label="Đóng"
                className="rounded-lg p-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                title="Đóng (ESC)"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* Code Body */}
          <div className="flex-1 overflow-auto bg-[var(--bg-code)]">
            {loading ? (
              <div className="flex items-center justify-center gap-2 py-16 text-xs text-[var(--text-muted)]">
                <Loader2 className="h-4 w-4 animate-spin text-violet-500 dark:text-violet-400" />
                Đang đọc nội dung file...
              </div>
            ) : error ? (
              <div className="flex flex-col items-center justify-center gap-2 px-6 py-14 text-center">
                <AlertCircle className="h-6 w-6 text-rose-700 dark:text-rose-400" />
                <div className="text-xs font-semibold text-[var(--text-primary)]">
                  Không thể xem nhanh file này
                </div>
                <p className="max-w-md text-[11px] text-[var(--text-muted)]">{error}</p>
              </div>
            ) : slice ? (
              <div className="min-w-max py-2 font-mono text-[12px] leading-[1.65]">
                {tokenizedLines.map((row) => (
                  <div
                    key={row.lineNumber}
                    ref={row.isHighlight ? highlightRowRef : undefined}
                    className={`relative flex items-stretch px-1.5 transition-colors hover:bg-[var(--bg-hover)] ${
                      row.isHighlight
                        ? 'bg-violet-500/16 before:absolute before:inset-y-0.5 before:left-0 before:w-[3px] before:rounded-r-full before:bg-violet-500'
                        : ''
                    }`}
                  >
                    <span
                      className={`w-12 shrink-0 select-none pr-3 text-right text-[11px] tabular-nums ${
                        row.isHighlight
                          ? 'font-bold text-violet-700 dark:text-violet-300'
                          : 'text-[var(--text-muted)]/70'
                      }`}
                    >
                      {row.lineNumber}
                    </span>
                    <code className="flex-1 whitespace-pre pr-6 text-[var(--text-primary)]">
                      {row.tokens.map((tok, idx) =>
                        tok.className ? (
                          <span key={idx} className={tok.className}>
                            {tok.text}
                          </span>
                        ) : (
                          <React.Fragment key={idx}>{tok.text}</React.Fragment>
                        )
                      )}
                    </code>
                  </div>
                ))}
              </div>
            ) : null}
          </div>

          {/* Footer */}
          {slice && (
            <div className="flex items-center justify-between bg-[var(--bg-elevated)] px-4 py-1.5 font-mono text-[10px] text-[var(--text-muted)]">
              <span className="tabular-nums">
                Hiển thị dòng {slice.startLine}–{slice.endLine} / {slice.totalLines} dòng (chỉ đọc)
              </span>
              <span>ESC để đóng</span>
            </div>
          )}
        </div>
      </div>
    );
  }
);

CodePeekModal.displayName = 'CodePeekModal';

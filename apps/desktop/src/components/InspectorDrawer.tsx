import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Dna,
  Eye,
  FileCode2,
  GitFork,
  Radio,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2
} from 'lucide-react';
import type {
  AngularUnit,
  CompilerCheckSummary,
  ConsistencyMetric,
  DuplicateMatch,
  Finding,
  ReviewRun
} from '@prism/shared';
import { fileBasename, parseInlineMarkdown, SEVERITY_META, SOURCE_META } from '../utils/format';

export type InspectorTab = 'drift' | 'dna' | 'blast' | 'accepted';

interface InspectorDrawerProps {
  width: number;
  run: ReviewRun;
  selectedUnit: AngularUnit | null;
  activeTab: InspectorTab;
  onChangeTab: (tab: InspectorTab) => void;
  onJumpToFile: (filePath: string, findingId?: string, line?: number) => void;
  onPeekFile: (filePath: string, line: number, title?: string, subtitle?: string) => void;
  onUnacceptFinding: (findingId: string) => void;
  onOpenExport: (initialTab: 'github' | 'prompt') => void;
}

export const InspectorDrawer: React.FC<InspectorDrawerProps> = React.memo(
  ({
    width,
    run,
    selectedUnit,
    activeTab,
    onChangeTab,
    onJumpToFile,
    onPeekFile,
    onUnacceptFinding,
    onOpenExport
  }) => {
    const acceptedFindings = useMemo(
      () => run.findings.filter((f) => f.decision === 'accepted'),
      [run.findings]
    );

    const blastCallers = selectedUnit?.blastRadius ?? [];
    const externalCallers = useMemo(
      () =>
        blastCallers
          .filter((b) => !b.inPr)
          .sort(
            (a, b) =>
              Number(Boolean(b.compilerBroken)) - Number(Boolean(a.compilerBroken)) ||
              a.filePath.localeCompare(b.filePath) ||
              a.line - b.line
          ),
      [blastCallers]
    );
    const internalCallers = useMemo(
      () =>
        blastCallers
          .filter((b) => b.inPr)
          .sort(
            (a, b) =>
              Number(Boolean(b.compilerBroken)) - Number(Boolean(a.compilerBroken)) ||
              a.filePath.localeCompare(b.filePath) ||
              a.line - b.line
          ),
      [blastCallers]
    );

    const tabs: Array<{
      id: InspectorTab;
      label: string;
      tooltip: string;
      count?: number;
      icon: React.ReactNode;
    }> = [
      {
        id: 'drift',
        label: 'Lệch chuẩn',
        tooltip: 'Consistency Drift — phát hiện phong cách code không đồng nhất trong PR',
        count: run.consistencyMetrics.filter((m) => m.driftScore > 0).length,
        icon: <GitFork className="h-3.5 w-3.5" />
      },
      {
        id: 'dna',
        label: 'Trùng lặp',
        tooltip: 'Repo DNA — đối chiếu constant, enum, helper trùng với tài sản sẵn có',
        count: run.duplicates.length,
        icon: <Dna className="h-3.5 w-3.5" />
      },
      {
        id: 'blast',
        label: 'Ảnh hưởng',
        tooltip: 'Blast Radius — các file ngoài PR đang gọi symbol vừa thay đổi',
        count: externalCallers.length,
        icon: <Radio className="h-3.5 w-3.5" />
      },
      {
        id: 'accepted',
        label: 'Đã chốt',
        tooltip: 'Danh sách nhận xét đã chấp nhận để xuất GitHub hoặc Fix Prompt',
        count: acceptedFindings.length,
        icon: <CheckCircle2 className="h-3.5 w-3.5" />
      }
    ];

    return (
      <aside
        style={{ width }}
        className="flex shrink-0 flex-col border-l border-[var(--border-hairline)] bg-[var(--bg-elevated)]"
      >
        {/* Contextual Mini-Tabs (Aligned cleanly with DiffWorkspace header) */}
        <div className="grid shrink-0 grid-cols-4 gap-1 border-b border-[var(--border-hairline)] px-2 py-2">
          {tabs.map((tab) => {
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                title={tab.tooltip}
                onClick={() => onChangeTab(tab.id)}
                className={`flex flex-col items-center justify-center gap-1 rounded-lg border px-1 py-1.5 text-[10px] font-medium transition-all ${
                  isActive
                    ? 'border-violet-500/40 bg-[var(--bg-active)] text-[var(--text-primary)]'
                    : 'border-transparent text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]'
                }`}
              >
                <div className="flex items-center gap-1">
                  {tab.icon}
                  {typeof tab.count === 'number' && tab.count > 0 && (
                    <span
                      className={`rounded-full px-1 font-mono text-[9px] font-bold tabular-nums ${
                        tab.id === 'accepted'
                          ? 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-300'
                          : tab.id === 'blast'
                            ? 'bg-rose-500/18 text-rose-700 dark:text-rose-300'
                            : 'bg-[var(--bg-surface-2)] text-[var(--text-primary)]'
                      }`}
                    >
                      {tab.count}
                    </span>
                  )}
                </div>
                <span className="truncate">{tab.label}</span>
              </button>
            );
          })}
        </div>

        {/* Tab Content */}
        <div className="flex-1 overflow-y-auto p-3.5">
          {activeTab === 'drift' && (
            <DriftPanel
              metrics={run.consistencyMetrics}
              onJumpToFile={onJumpToFile}
            />
          )}

          {activeTab === 'dna' && (
            <RepoDnaPanel
              summary={run.repoDnaSummary}
              duplicates={run.duplicates}
              onJumpToFile={onJumpToFile}
              onPeekFile={onPeekFile}
            />
          )}

          {activeTab === 'blast' && (
            <BlastRadiusPanel
              unit={selectedUnit}
              compilerCheck={run.compilerCheck}
              externalCallers={externalCallers}
              internalCallers={internalCallers}
              onJumpToFile={onJumpToFile}
              onPeekFile={onPeekFile}
            />
          )}

          {activeTab === 'accepted' && (
            <AcceptedQueuePanel
              accepted={acceptedFindings}
              onUnaccept={onUnacceptFinding}
              onJumpToFile={onJumpToFile}
              onOpenExport={onOpenExport}
            />
          )}
        </div>
      </aside>
    );
  }
);

InspectorDrawer.displayName = 'InspectorDrawer';

// ── 1. Consistency Drift Panel ───────────────────────────────────────────────

const DriftPanel: React.FC<{
  metrics: ConsistencyMetric[];
  onJumpToFile: (filePath: string) => void;
}> = ({ metrics, onJumpToFile }) => {
  const [expandedMetrics, setExpandedMetrics] = useState<Record<string, boolean>>({});

  if (metrics.length === 0) {
    return (
      <EmptyInspector
        icon={<GitFork className="h-6 w-6 text-emerald-700 dark:text-emerald-400" />}
        title="Code trong PR đồng nhất 100%"
        sub="Không phát hiện sự trộn lẫn phong cách giữa các file hay lệch chuẩn Repo DNA."
      />
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="text-[11px] leading-relaxed text-[var(--text-muted)]">
        Phát hiện dấu hiệu nhiều phiên AI code không đồng nhất trong cùng PR hoặc lệch chuẩn dự án.
      </div>

      {metrics.map((metric) => {
        const hasDrift = metric.driftScore > 0;
        const expanded = Boolean(expandedMetrics[metric.id]);
        const visibleOutliers = expanded ? metric.outlierFiles : metric.outlierFiles.slice(0, 4);
        const hiddenCount = Math.max(0, metric.outlierFiles.length - 4);

        return (
          <div key={metric.id} className="prism-card rounded-xl p-3">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="text-xs font-semibold text-[var(--text-primary)]">
                  {metric.name}
                </div>
                <div className="mt-0.5 text-[10px] text-[var(--text-muted)]">
                  Chuẩn repo:{' '}
                  <span className="font-mono font-semibold text-emerald-700 dark:text-emerald-300">
                    {metric.canonicalLabel}
                  </span>
                </div>
              </div>
              <span
                className={`shrink-0 rounded-full px-2 py-0.5 font-mono text-[10px] font-bold tabular-nums ${
                  hasDrift
                    ? 'bg-violet-500/18 text-violet-700 dark:text-violet-300'
                    : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                }`}
              >
                {hasDrift ? `Lệch ${metric.driftScore}%` : 'Chuẩn'}
              </span>
            </div>

            {/* Stacked Horizontal Split Bar */}
            <div className="mt-2.5 flex h-2 w-full overflow-hidden rounded-full bg-[var(--bg-surface-2)]">
              {metric.variants.map((v, idx) => (
                <div
                  key={v.label}
                  style={{ width: `${Math.max(v.percentage, v.count > 0 ? 6 : 0)}%` }}
                  className={`h-full transition-all ${
                    v.isCanonical
                      ? 'bg-gradient-to-r from-emerald-500 to-teal-400'
                      : idx === 1
                        ? 'bg-gradient-to-r from-amber-500 to-orange-400'
                        : 'bg-violet-500'
                  }`}
                  title={`${v.label}: ${v.count} files (${v.percentage}%)`}
                />
              ))}
            </div>

            {/* Legend */}
            <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5 text-[10px]">
              {metric.variants.map((v) => (
                <div key={v.label} className="flex items-center gap-1">
                  <span
                    className={`h-2 w-2 rounded-full ${
                      v.isCanonical ? 'bg-emerald-500' : 'bg-amber-500'
                    }`}
                  />
                  <span className="font-medium text-[var(--text-secondary)]">
                    {v.label}
                  </span>
                  <span className="font-mono font-semibold text-[var(--text-primary)] tabular-nums">
                    {v.percentage}%
                  </span>
                  <span className="font-mono text-[var(--text-muted)] tabular-nums">
                    ({v.count})
                  </span>
                </div>
              ))}
            </div>

            {/* Sleek Hover Rows for Outlier Files (First 4 + Show More toggle) */}
            {metric.outlierFiles.length > 0 && (
              <div className="mt-2.5 border-t border-[var(--border-hairline)] pt-2">
                <div className="mb-1 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                  File lệch chuẩn ({metric.outlierFiles.length}):
                </div>
                <div className="flex flex-col gap-0.5">
                  {visibleOutliers.map((filePath) => (
                    <button
                      key={filePath}
                      type="button"
                      onClick={() => onJumpToFile(filePath)}
                      className="group flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left font-mono text-[10.5px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      title={filePath}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <FileCode2 className="h-3 w-3 shrink-0 text-amber-700/80 dark:text-amber-300/80" />
                        <span className="truncate">{fileBasename(filePath)}</span>
                      </span>
                      <ArrowRight className="h-3 w-3 shrink-0 text-[var(--text-muted)] opacity-0 transition-opacity group-hover:opacity-100" />
                    </button>
                  ))}
                </div>
                {hiddenCount > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedMetrics((prev) => ({ ...prev, [metric.id]: !prev[metric.id] }))
                    }
                    className="mt-1 inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10.5px] font-medium text-violet-700 transition-colors hover:bg-violet-500/10 dark:text-violet-300"
                  >
                    {expanded ? (
                      <>
                        <ChevronUp className="h-3 w-3" />
                        Thu gọn
                      </>
                    ) : (
                      <>
                        <ChevronDown className="h-3 w-3" />
                        Hiện thêm {hiddenCount} file
                      </>
                    )}
                  </button>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};

// ── 2. Repo DNA & Duplicates Panel ───────────────────────────────────────────

const RepoDnaPanel: React.FC<{
  summary?: ReviewRun['repoDnaSummary'];
  duplicates: DuplicateMatch[];
  onJumpToFile: (filePath: string) => void;
  onPeekFile: (filePath: string, line: number, title?: string, subtitle?: string) => void;
}> = ({ summary, duplicates, onJumpToFile, onPeekFile }) => {
  const gp = summary?.goldenPatterns;

  return (
    <div className="flex flex-col gap-3.5">
      {summary && (
        <div className="prism-card rounded-xl p-3">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
            <Dna className="h-3.5 w-3.5 text-amber-700 dark:text-amber-300" />
            <span>Hồ sơ Repo DNA</span>
          </div>

          <div className="mt-2.5 grid grid-cols-2 gap-2">
            <div className="rounded-lg bg-[var(--bg-surface-2)]/70 px-2.5 py-2">
              <div className="text-[10px] text-[var(--text-muted)]">Tài sản đã lập chỉ mục</div>
              <div className="mt-0.5 font-mono text-base font-bold text-[var(--text-primary)] tabular-nums">
                {summary.totalAssets}
              </div>
            </div>
            <div className="rounded-lg bg-[var(--bg-surface-2)]/70 px-2.5 py-2">
              <div className="text-[10px] text-[var(--text-muted)]">Shared Constants</div>
              <div className="mt-0.5 font-mono text-base font-bold text-amber-700 tabular-nums dark:text-amber-300">
                {summary.sharedConstantsCount}
              </div>
            </div>
          </div>

          {gp && (
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              <GoldenPill label="DI" value={gp.diStyle} />
              <GoldenPill label="State" value={gp.stateStyle} />
              <GoldenPill
                label="Template"
                value={gp.controlFlowStyle === 'modern-at' ? '@if/@for' : gp.controlFlowStyle}
              />
              <GoldenPill label="CD" value={gp.changeDetectionDefault} />
              <GoldenPill label="Style" value={gp.componentStyle} />
            </div>
          )}
        </div>
      )}

      <div>
        <div className="mb-2 flex items-center justify-between text-[11px] font-semibold text-[var(--text-primary)]">
          <span>Trùng lặp & Đẻ thừa phát hiện</span>
          <span className="font-mono text-[10px] text-amber-700 tabular-nums dark:text-amber-300">
            {duplicates.length} mục
          </span>
        </div>

        {duplicates.length === 0 ? (
          <EmptyInspector
            icon={<Dna className="h-6 w-6 text-emerald-700 dark:text-emerald-400" />}
            title="Không có file trùng lặp"
            sub="Tất cả constant, enum và helper mới tạo không trùng với tài sản sẵn có."
          />
        ) : (
          <div className="flex flex-col gap-2">
            {duplicates.map((dup, idx) => (
              <div
                key={`${dup.newFilePath}-${dup.newSymbol}-${idx}`}
                onClick={() => onJumpToFile(dup.newFilePath)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onJumpToFile(dup.newFilePath);
                  }
                }}
                className="prism-card group flex cursor-pointer flex-col gap-1.5 rounded-xl p-3 text-left transition-all hover:border-amber-500/40"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-mono text-xs font-semibold text-amber-700 dark:text-amber-300">
                    {dup.newSymbol}
                  </span>
                  <span className="shrink-0 rounded-full bg-amber-500/18 px-1.5 py-0.5 font-mono text-[10px] font-bold text-amber-700 tabular-nums dark:text-amber-300">
                    {Math.round(dup.similarity * 100)}%
                  </span>
                </div>

                <div className="flex items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
                  <span className="truncate font-mono text-rose-700 dark:text-rose-300">
                    {fileBasename(dup.newFilePath)}
                  </span>
                  <ArrowRight className="h-3 w-3 shrink-0" />
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onPeekFile(
                        dup.existingAsset.filePath,
                        dup.existingAsset.line,
                        dup.existingAsset.name,
                        'Tài sản sẵn có trong Repo DNA'
                      );
                    }}
                    className="inline-flex min-w-0 items-center gap-1 truncate rounded px-1 py-0.5 font-mono text-emerald-700 transition-colors hover:bg-emerald-500/12 hover:underline dark:text-emerald-300"
                    title={`Xem nhanh ${dup.existingAsset.filePath}:${dup.existingAsset.line}`}
                  >
                    <Eye className="h-2.5 w-2.5 shrink-0" />
                    <span className="truncate">{fileBasename(dup.existingAsset.filePath)}</span>
                  </button>
                </div>

                {dup.overlappingValues.length > 0 && (
                  <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                    Giá trị: {dup.overlappingValues.slice(0, 4).join(', ')}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

const GoldenPill: React.FC<{ label: string; value: string }> = ({ label, value }) => (
  <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface-2)]/70 px-2 py-0.5 text-[10px]">
    <span className="text-[var(--text-muted)]">{label}:</span>
    <span className="font-mono font-semibold text-violet-700 dark:text-violet-300">{value}</span>
  </span>
);

// ── 3. Blast Radius Panel ────────────────────────────────────────────────────

const BlastRadiusPanel: React.FC<{
  unit: AngularUnit | null;
  compilerCheck?: CompilerCheckSummary;
  externalCallers: AngularUnit['blastRadius'];
  internalCallers: AngularUnit['blastRadius'];
  onJumpToFile: (filePath: string, findingId?: string, line?: number) => void;
  onPeekFile: (filePath: string, line: number, title?: string, subtitle?: string) => void;
}> = ({ unit, compilerCheck, externalCallers, internalCallers, onJumpToFile, onPeekFile }) => {
  const compilerBanner = compilerCheck?.ran ? (
    <div
      className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-[11px] font-semibold ${
        compilerCheck.brokenExternalCallers > 0
          ? 'border-rose-500/40 bg-rose-500/12 text-rose-700 dark:text-rose-300'
          : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
      }`}
    >
      <span className="inline-flex items-center gap-1.5">
        {compilerCheck.brokenExternalCallers > 0 ? (
          <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
        ) : (
          <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
        )}
        <span>
          {compilerCheck.brokenExternalCallers > 0
            ? `${compilerCheck.tool === 'none' ? 'tsc/ngc' : compilerCheck.tool}: ${compilerCheck.brokenExternalCallers} caller vỡ build`
            : `✓ Build sạch (0 caller vỡ)`}
        </span>
      </span>
      <span className="font-mono text-[10px] font-normal opacity-80 tabular-nums">
        {compilerCheck.tool !== 'none' ? compilerCheck.tool : 'tsc'}
        {compilerCheck.durationMs > 0 ? ` · ${(compilerCheck.durationMs / 1000).toFixed(1)}s` : ''}
      </span>
    </div>
  ) : null;

  if (!unit) {
    return (
      <div className="flex flex-col gap-3">
        {compilerBanner}
        <EmptyInspector
          icon={<Radio className="h-6 w-6 text-[var(--text-muted)]" />}
          title="Chưa chọn Unit"
          sub="Chọn một Angular Unit để xem phạm vi ảnh hưởng tới các file ngoài PR."
        />
      </div>
    );
  }

  if (externalCallers.length === 0 && internalCallers.length === 0) {
    return (
      <div className="flex flex-col gap-3">
        {compilerBanner}
        <EmptyInspector
          icon={<Radio className="h-6 w-6 text-emerald-700 dark:text-emerald-400" />}
          title="Phạm vi ảnh hưởng an toàn"
          sub={`Không tìm thấy file nào bên ngoài PR đang gọi trực tiếp symbol đã thay đổi trong ${unit.name}.`}
        />
      </div>
    );
  }

  // Hoist single repeated symbol name to header when all callers share the same symbol
  const allCallers = [...externalCallers, ...internalCallers];
  const uniqueSymbols = Array.from(new Set(allCallers.map((c) => c.symbol).filter(Boolean)));
  const sharedSymbol = uniqueSymbols.length === 1 ? uniqueSymbols[0] : null;
  const brokenExternalCount = externalCallers.filter((c) => c.compilerBroken).length;

  return (
    <div className="flex flex-col gap-3">
      {compilerBanner}

      <div className="text-[11px] leading-relaxed text-[var(--text-muted)]">
        Các vị trí đang phụ thuộc vào{' '}
        {sharedSymbol ? (
          <code className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-rose-700 dark:text-rose-300">
            {sharedSymbol}
          </code>
        ) : (
          <span>symbol bị sửa</span>
        )}{' '}
        trong <span className="font-semibold text-[var(--text-primary)]">{unit.name}</span>.
      </div>

      {externalCallers.length > 0 && (
        <div>
          <div className="mb-2 flex items-center justify-between text-[11px] font-semibold text-rose-700 dark:text-rose-300">
            <span>
              Ngoài PR (Bấm để xem code)
              {brokenExternalCount > 0 ? ` · ${brokenExternalCount} vỡ build` : ''}
            </span>
            <span className="font-mono tabular-nums">{externalCallers.length}</span>
          </div>
          <div className="flex flex-col gap-2">
            {externalCallers.map((c, idx) => (
              <button
                key={`${c.filePath}-${c.line}-${idx}`}
                type="button"
                onClick={() =>
                  onPeekFile(c.filePath, c.line, c.symbol, `Caller ngoài PR của ${unit.name}`)
                }
                className={`prism-card group w-full rounded-xl p-2.5 text-left transition-all hover:bg-[var(--bg-hover)] ${
                  c.compilerBroken
                    ? 'border-rose-500/55 bg-rose-500/[0.06] hover:border-rose-500/80'
                    : 'border-rose-500/25 hover:border-rose-500/50'
                }`}
              >
                {c.compilerBroken && (
                  <div className="mb-1.5 flex flex-col gap-1">
                    <span className="inline-flex w-fit items-center gap-1 rounded-md border border-rose-500/45 bg-rose-500/18 px-1.5 py-0.5 font-mono text-[9.5px] font-bold tracking-wide text-rose-700 dark:text-rose-200">
                      <AlertTriangle className="h-2.5 w-2.5" />
                      LỖI COMPILE{c.compilerCode ? ` · ${c.compilerCode}` : ''}
                    </span>
                    {c.compilerMessage && (
                      <p className="font-mono text-[10px] leading-snug text-rose-700 dark:text-rose-300">
                        {c.compilerMessage}
                      </p>
                    )}
                  </div>
                )}

                <div className="flex items-center justify-between gap-2">
                  <span
                    className="flex min-w-0 items-baseline font-mono text-[11px] font-semibold text-[var(--text-primary)]"
                    title={`${c.filePath}:${c.line}`}
                  >
                    <span className="min-w-0 truncate">{fileBasename(c.filePath)}</span>
                    <span className="shrink-0 text-[var(--text-muted)]">:{c.line}</span>
                  </span>
                  {sharedSymbol ? (
                    <span className="inline-flex shrink-0 items-center gap-1 text-[10px] font-medium text-rose-700 opacity-75 group-hover:opacity-100 dark:text-rose-300">
                      <Eye className="h-3 w-3" />
                      Xem
                    </span>
                  ) : (
                    <span className="shrink-0 whitespace-nowrap rounded bg-rose-500/15 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-rose-700 dark:text-rose-300">
                      {c.symbol}
                    </span>
                  )}
                </div>
                <div className="mt-0.5 truncate font-mono text-[10px] text-[var(--text-muted)]">
                  {c.filePath}
                </div>
                <pre className="mt-1.5 overflow-x-auto rounded-md bg-[var(--bg-code)] px-2 py-1 font-mono text-[10px] text-[var(--text-secondary)]">
                  {c.snippet}
                </pre>
              </button>
            ))}
          </div>
        </div>
      )}

      {internalCallers.length > 0 && (
        <div>
          <div className="mb-2 flex items-center justify-between text-[11px] font-semibold text-[var(--text-secondary)]">
            <span>Bên trong PR (Bấm để nhảy tới)</span>
            <span className="font-mono tabular-nums">{internalCallers.length}</span>
          </div>
          <div className="flex flex-col gap-1">
            {internalCallers.map((c, idx) => (
              <button
                key={`${c.filePath}-${c.line}-${idx}`}
                type="button"
                onClick={() => onJumpToFile(c.filePath, undefined, c.line)}
                className="group flex w-full items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface-2)]/50 px-2.5 py-1.5 text-left font-mono text-[11px] transition-colors hover:border-violet-500/35 hover:bg-[var(--bg-hover)]"
                title={c.filePath}
              >
                <span
                  className="flex min-w-0 items-baseline text-[var(--text-primary)]"
                  title={`${c.filePath}:${c.line}`}
                >
                  <span className="min-w-0 truncate">{fileBasename(c.filePath)}</span>
                  <span className="shrink-0 text-[var(--text-muted)]">:{c.line}</span>
                </span>
                {!sharedSymbol ? (
                  <span className="shrink-0 whitespace-nowrap text-[10px] text-violet-700 dark:text-violet-300">
                    {c.symbol}
                  </span>
                ) : (
                  <ArrowRight className="h-3 w-3 shrink-0 text-[var(--text-muted)] opacity-60 group-hover:opacity-100" />
                )}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

// ── 4. Accepted Queue Panel ──────────────────────────────────────────────────

const AcceptedQueuePanel: React.FC<{
  accepted: Finding[];
  onUnaccept: (findingId: string) => void;
  onJumpToFile: (filePath: string, findingId: string) => void;
  onOpenExport: (initialTab: 'github' | 'prompt') => void;
}> = ({ accepted, onUnaccept, onJumpToFile, onOpenExport }) => (
  <div className="flex flex-col gap-3">
    {accepted.length === 0 ? (
      <EmptyInspector
        icon={<CheckCircle2 className="h-6 w-6 text-[var(--text-muted)]" />}
        title="Chưa có comment nào được chốt"
        sub="Bấm “Chấp nhận” (hoặc phím a) trên các thẻ lỗi trong diff để gom vào danh sách xuất GitHub / Fix Prompt."
      />
    ) : (
      <>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => onOpenExport('github')}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-violet-500/35 bg-violet-500/12 py-2 text-[11px] font-semibold text-violet-700 transition-colors hover:bg-violet-500/20 dark:text-violet-300"
          >
            <Send className="h-3 w-3" />
            Đẩy GitHub ({accepted.length})
          </button>
          <button
            type="button"
            onClick={() => onOpenExport('prompt')}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface-2)] py-2 text-[11px] font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
          >
            <Sparkles className="h-3 w-3 text-violet-700 dark:text-violet-300" />
            Fix Prompt
          </button>
        </div>

        <div className="flex flex-col gap-2">
          {accepted.map((f) => {
            const sev = SEVERITY_META[f.severity];
            const src = SOURCE_META[f.source];
            return (
              <div
                key={f.id}
                className="prism-card group rounded-xl p-2.5 transition-colors hover:border-[var(--border-strong)]"
              >
                <div className="flex items-start justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => onJumpToFile(f.filePath, f.id)}
                    className="min-w-0 flex-1 text-left"
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${sev.dotClass}`} />
                      <span
                        className="flex min-w-0 items-baseline font-mono text-[10px] text-[var(--text-muted)]"
                        title={`${f.filePath}:${f.line}`}
                      >
                        <span className="min-w-0 truncate">{fileBasename(f.filePath)}</span>
                        <span className="shrink-0">:{f.line}</span>
                      </span>
                      <span
                        className={`shrink-0 whitespace-nowrap rounded border px-1 py-0 font-mono text-[9px] font-medium ${src.badgeClass}`}
                      >
                        {src.shortLabel}
                      </span>
                    </div>
                    <div className="mt-1 line-clamp-2 text-xs font-medium text-[var(--text-primary)]">
                      {parseInlineMarkdown(f.title).map((seg, i) =>
                        seg.type === 'code' ? (
                          <code
                            key={i}
                            className="mx-0.5 rounded bg-[var(--bg-surface-2)] px-1 py-0.5 font-mono text-[10.5px]"
                          >
                            {seg.value}
                          </code>
                        ) : seg.type === 'bold' ? (
                          <strong key={i} className="font-semibold">
                            {seg.value}
                          </strong>
                        ) : (
                          <React.Fragment key={i}>{seg.value}</React.Fragment>
                        )
                      )}
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => onUnaccept(f.id)}
                    title="Gỡ khỏi danh sách đã chốt"
                    className="shrink-0 rounded p-1 text-[var(--text-muted)] opacity-60 transition-colors hover:bg-rose-500/15 hover:text-rose-700 group-hover:opacity-100 dark:hover:text-rose-300"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </>
    )}
  </div>
);

const EmptyInspector: React.FC<{
  icon: React.ReactNode;
  title: string;
  sub: string;
}> = ({ icon, title, sub }) => (
  <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-hairline)] bg-[var(--bg-canvas)]/40 px-4 py-10 text-center">
    {icon}
    <div className="mt-2.5 text-xs font-semibold text-[var(--text-primary)]">{title}</div>
    <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">{sub}</p>
  </div>
);

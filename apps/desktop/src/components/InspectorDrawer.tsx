import React, { useMemo } from 'react';
import {
  ArrowRight,
  CheckCheck,
  CheckCircle2,
  Dna,
  GitFork,
  Radio,
  Send,
  Sparkles,
  Trash2
} from 'lucide-react';
import type {
  AngularUnit,
  ConsistencyMetric,
  DuplicateMatch,
  Finding,
  ReviewRun
} from '@prism/shared';
import { fileBasename, SEVERITY_META, SOURCE_META } from '../utils/format';

export type InspectorTab = 'drift' | 'dna' | 'blast' | 'accepted';

interface InspectorDrawerProps {
  run: ReviewRun;
  selectedUnit: AngularUnit | null;
  activeTab: InspectorTab;
  onChangeTab: (tab: InspectorTab) => void;
  onJumpToFile: (filePath: string, findingId?: string) => void;
  onUnacceptFinding: (findingId: string) => void;
  onAcceptAllAstHigh: () => void;
  onOpenExport: (initialTab: 'github' | 'prompt') => void;
  batchAccepting: boolean;
}

export const InspectorDrawer: React.FC<InspectorDrawerProps> = ({
  run,
  selectedUnit,
  activeTab,
  onChangeTab,
  onJumpToFile,
  onUnacceptFinding,
  onAcceptAllAstHigh,
  onOpenExport,
  batchAccepting
}) => {
  const acceptedFindings = useMemo(
    () => run.findings.filter((f) => f.decision === 'accepted'),
    [run.findings]
  );

  const pendingAstHighCount = useMemo(
    () =>
      run.findings.filter(
        (f) =>
          f.decision === 'pending' &&
          f.source === 'ast-100' &&
          (f.severity === 'critical' || f.severity === 'high')
      ).length,
    [run.findings]
  );

  const blastCallers = selectedUnit?.blastRadius ?? [];
  const externalCallers = blastCallers.filter((b) => !b.inPr);
  const internalCallers = blastCallers.filter((b) => b.inPr);

  const tabs: Array<{
    id: InspectorTab;
    label: string;
    count?: number;
    icon: React.ReactNode;
  }> = [
    {
      id: 'drift',
      label: 'Lệch chuẩn',
      count: run.consistencyMetrics.filter((m) => m.driftScore > 0).length,
      icon: <GitFork className="h-3.5 w-3.5" />
    },
    {
      id: 'dna',
      label: 'Repo DNA',
      count: run.duplicates.length,
      icon: <Dna className="h-3.5 w-3.5" />
    },
    {
      id: 'blast',
      label: 'Blast Radius',
      count: externalCallers.length,
      icon: <Radio className="h-3.5 w-3.5" />
    },
    {
      id: 'accepted',
      label: 'Đã chốt',
      count: acceptedFindings.length,
      icon: <CheckCircle2 className="h-3.5 w-3.5" />
    }
  ];

  return (
    <aside className="flex w-[348px] shrink-0 flex-col border-l border-[var(--border-hairline)] bg-[var(--bg-elevated)]">
      {/* Contextual Mini-Tabs */}
      <div className="grid grid-cols-4 gap-1 border-b border-[var(--border-hairline)] p-2">
        {tabs.map((tab) => {
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => onChangeTab(tab.id)}
              className={`flex flex-col items-center gap-1 rounded-lg border px-1 py-1.5 text-[10px] font-medium transition-all ${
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
                        ? 'bg-emerald-500/20 text-emerald-400'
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
          />
        )}

        {activeTab === 'blast' && (
          <BlastRadiusPanel
            unit={selectedUnit}
            externalCallers={externalCallers}
            internalCallers={internalCallers}
          />
        )}

        {activeTab === 'accepted' && (
          <AcceptedQueuePanel
            accepted={acceptedFindings}
            pendingAstHighCount={pendingAstHighCount}
            batchAccepting={batchAccepting}
            onAcceptAllAstHigh={onAcceptAllAstHigh}
            onUnaccept={onUnacceptFinding}
            onJumpToFile={onJumpToFile}
            onOpenExport={onOpenExport}
          />
        )}
      </div>
    </aside>
  );
};

// ── 1. Consistency Drift Panel ───────────────────────────────────────────────

const DriftPanel: React.FC<{
  metrics: ConsistencyMetric[];
  onJumpToFile: (filePath: string) => void;
}> = ({ metrics, onJumpToFile }) => {
  if (metrics.length === 0) {
    return (
      <EmptyInspector
        icon={<GitFork className="h-6 w-6 text-emerald-400" />}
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
        return (
          <div
            key={metric.id}
            className="prism-card rounded-xl p-3"
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <div className="text-xs font-semibold text-[var(--text-primary)]">
                  {metric.name}
                </div>
                <div className="mt-0.5 text-[10px] text-[var(--text-muted)]">
                  Chuẩn repo:{' '}
                  <span className="font-mono font-semibold text-emerald-400">
                    {metric.canonicalLabel}
                  </span>
                </div>
              </div>
              <span
                className={`shrink-0 rounded-full px-2 py-0.5 font-mono text-[10px] font-bold tabular-nums ${
                  hasDrift
                    ? 'bg-violet-500/18 text-violet-300'
                    : 'bg-emerald-500/15 text-emerald-400'
                }`}
              >
                {hasDrift ? `Lệch ${metric.driftScore}%` : 'Chuẩn'}
              </span>
            </div>

            {/* Stacked Horizontal Split Bar */}
            <div className="mt-2.5 flex h-2.5 w-full overflow-hidden rounded-full bg-[var(--bg-canvas)]">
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
                      v.isCanonical ? 'bg-emerald-400' : 'bg-amber-400'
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

            {/* Clickable Outlier File Chips */}
            {metric.outlierFiles.length > 0 && (
              <div className="mt-2.5 border-t border-[var(--border-hairline)] pt-2">
                <div className="mb-1.5 text-[10px] font-medium text-amber-400">
                  File lệch chuẩn ({metric.outlierFiles.length}) — bấm để nhảy tới:
                </div>
                <div className="flex flex-wrap gap-1">
                  {metric.outlierFiles.map((filePath) => (
                    <button
                      key={filePath}
                      type="button"
                      onClick={() => onJumpToFile(filePath)}
                      className="rounded-md border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-500 dark:text-amber-300 transition-colors hover:bg-amber-500/20"
                      title={filePath}
                    >
                      {fileBasename(filePath)}
                    </button>
                  ))}
                </div>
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
}> = ({ summary, duplicates, onJumpToFile }) => {
  const gp = summary?.goldenPatterns;

  return (
    <div className="flex flex-col gap-3.5">
      {summary && (
        <div className="prism-card rounded-xl p-3">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
            <Dna className="h-3.5 w-3.5 text-amber-400" />
            <span>Hồ sơ Repo DNA</span>
          </div>

          <div className="mt-2.5 grid grid-cols-2 gap-2">
            <div className="rounded-lg bg-[var(--bg-canvas)]/70 px-2.5 py-2">
              <div className="text-[10px] text-[var(--text-muted)]">Tài sản đã lập chỉ mục</div>
              <div className="mt-0.5 font-mono text-base font-bold text-[var(--text-primary)] tabular-nums">
                {summary.totalAssets}
              </div>
            </div>
            <div className="rounded-lg bg-[var(--bg-canvas)]/70 px-2.5 py-2">
              <div className="text-[10px] text-[var(--text-muted)]">Shared Constants</div>
              <div className="mt-0.5 font-mono text-base font-bold text-amber-400 tabular-nums">
                {summary.sharedConstantsCount}
              </div>
            </div>
          </div>

          {gp && (
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              <GoldenPill label="DI" value={gp.diStyle} />
              <GoldenPill label="State" value={gp.stateStyle} />
              <GoldenPill label="Template" value={gp.controlFlowStyle === 'modern-at' ? '@if/@for' : gp.controlFlowStyle} />
              <GoldenPill label="CD" value={gp.changeDetectionDefault} />
              <GoldenPill label="Style" value={gp.componentStyle} />
            </div>
          )}
        </div>
      )}

      <div>
        <div className="mb-2 flex items-center justify-between text-[11px] font-semibold text-[var(--text-primary)]">
          <span>Trùng lặp & Đẻ thừa phát hiện</span>
          <span className="font-mono text-[10px] text-amber-400 tabular-nums">
            {duplicates.length} mục
          </span>
        </div>

        {duplicates.length === 0 ? (
          <EmptyInspector
            icon={<Dna className="h-6 w-6 text-emerald-400" />}
            title="Không có file trùng lặp"
            sub="Tất cả constant, enum và helper mới tạo không trùng với tài sản sẵn có."
          />
        ) : (
          <div className="flex flex-col gap-2">
            {duplicates.map((dup, idx) => (
              <button
                key={`${dup.newFilePath}-${dup.newSymbol}-${idx}`}
                type="button"
                onClick={() => onJumpToFile(dup.newFilePath)}
                className="prism-card group flex flex-col gap-1.5 rounded-xl p-3 text-left transition-all hover:border-amber-500/40"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-mono text-xs font-semibold text-amber-400">
                    {dup.newSymbol}
                  </span>
                  <span className="shrink-0 rounded-full bg-amber-500/18 px-1.5 py-0.5 font-mono text-[10px] font-bold text-amber-400 tabular-nums">
                    {Math.round(dup.similarity * 100)}%
                  </span>
                </div>

                <div className="flex items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
                  <span className="truncate font-mono text-rose-400">
                    {fileBasename(dup.newFilePath)}
                  </span>
                  <ArrowRight className="h-3 w-3 shrink-0" />
                  <span className="truncate font-mono text-emerald-400">
                    {fileBasename(dup.existingAsset.filePath)}
                  </span>
                </div>

                {dup.overlappingValues.length > 0 && (
                  <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                    Giá trị: {dup.overlappingValues.slice(0, 4).join(', ')}
                  </div>
                )}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

const GoldenPill: React.FC<{ label: string; value: string }> = ({ label, value }) => (
  <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-canvas)]/70 px-2 py-0.5 text-[10px]">
    <span className="text-[var(--text-muted)]">{label}:</span>
    <span className="font-mono font-semibold text-violet-400">{value}</span>
  </span>
);

// ── 3. Blast Radius Panel ────────────────────────────────────────────────────

const BlastRadiusPanel: React.FC<{
  unit: AngularUnit | null;
  externalCallers: AngularUnit['blastRadius'];
  internalCallers: AngularUnit['blastRadius'];
}> = ({ unit, externalCallers, internalCallers }) => {
  if (!unit) {
    return (
      <EmptyInspector
        icon={<Radio className="h-6 w-6 text-[var(--text-muted)]" />}
        title="Chưa chọn Unit"
        sub="Chọn một Angular Unit để xem phạm vi ảnh hưởng tới các file ngoài PR."
      />
    );
  }

  if (externalCallers.length === 0 && internalCallers.length === 0) {
    return (
      <EmptyInspector
        icon={<Radio className="h-6 w-6 text-emerald-400" />}
        title="Phạm vi ảnh hưởng an toàn"
        sub={`Không tìm thấy file nào bên ngoài PR đang gọi trực tiếp symbol đã thay đổi trong ${unit.name}.`}
      />
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="text-[11px] leading-relaxed text-[var(--text-muted)]">
        Các vị trí đang phụ thuộc vào symbol bị sửa trong{' '}
        <span className="font-semibold text-[var(--text-primary)]">{unit.name}</span>.
      </div>

      {externalCallers.length > 0 && (
        <div>
          <div className="mb-2 flex items-center justify-between text-[11px] font-semibold text-rose-400">
            <span>Ngoài PR (Cần kiểm tra kỹ!)</span>
            <span className="font-mono tabular-nums">{externalCallers.length}</span>
          </div>
          <div className="flex flex-col gap-2">
            {externalCallers.map((c, idx) => (
              <div
                key={`${c.filePath}-${c.line}-${idx}`}
                className="prism-card rounded-xl border-rose-500/25 p-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-mono text-[11px] font-semibold text-[var(--text-primary)]" title={c.filePath}>
                    {fileBasename(c.filePath)}:{c.line}
                  </span>
                  <span className="shrink-0 rounded bg-rose-500/15 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-rose-400">
                    {c.symbol}
                  </span>
                </div>
                <div className="mt-1 truncate font-mono text-[10px] text-[var(--text-muted)]">
                  {c.filePath}
                </div>
                <pre className="mt-1.5 overflow-x-auto rounded-md bg-[var(--bg-code)] px-2 py-1 font-mono text-[10px] text-[var(--text-secondary)]">
                  {c.snippet}
                </pre>
              </div>
            ))}
          </div>
        </div>
      )}

      {internalCallers.length > 0 && (
        <div>
          <div className="mb-2 flex items-center justify-between text-[11px] font-semibold text-[var(--text-secondary)]">
            <span>Bên trong PR</span>
            <span className="font-mono tabular-nums">{internalCallers.length}</span>
          </div>
          <div className="flex flex-col gap-1.5">
            {internalCallers.map((c, idx) => (
              <div
                key={`${c.filePath}-${c.line}-${idx}`}
                className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)]/60 p-2 text-[11px]"
              >
                <div className="flex items-center justify-between gap-2 font-mono">
                  <span className="truncate text-[var(--text-primary)]">
                    {fileBasename(c.filePath)}:{c.line}
                  </span>
                  <span className="text-[10px] text-violet-400">{c.symbol}</span>
                </div>
              </div>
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
  pendingAstHighCount: number;
  batchAccepting: boolean;
  onAcceptAllAstHigh: () => void;
  onUnaccept: (findingId: string) => void;
  onJumpToFile: (filePath: string, findingId: string) => void;
  onOpenExport: (initialTab: 'github' | 'prompt') => void;
}> = ({
  accepted,
  pendingAstHighCount,
  batchAccepting,
  onAcceptAllAstHigh,
  onUnaccept,
  onJumpToFile,
  onOpenExport
}) => (
  <div className="flex flex-col gap-3">
    {/* Power Action: Batch accept all AST Critical/High */}
    {pendingAstHighCount > 0 && (
      <button
        type="button"
        disabled={batchAccepting}
        onClick={onAcceptAllAstHigh}
        className="flex w-full items-center justify-between gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/12 px-3 py-2.5 text-left transition-colors hover:bg-emerald-500/20 disabled:opacity-50"
      >
        <div className="flex items-center gap-2">
          <CheckCheck className="h-4 w-4 shrink-0 text-emerald-400" />
          <div>
            <div className="text-xs font-semibold text-emerald-400">
              Chốt nhanh toàn bộ [AST 100%]
            </div>
            <div className="text-[10px] text-[var(--text-secondary)]">
              Chấp nhận {pendingAstHighCount} lỗi Critical/High chính xác tuyệt đối
            </div>
          </div>
        </div>
        <span className="rounded-full bg-emerald-500/20 px-2 py-0.5 font-mono text-[10px] font-bold text-emerald-300 tabular-nums">
          +{pendingAstHighCount}
        </span>
      </button>
    )}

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
            className="prism-btn-glow flex flex-1 items-center justify-center gap-1.5 rounded-lg py-2 text-[11px] font-semibold"
          >
            <Send className="h-3 w-3" />
            Đẩy GitHub ({accepted.length})
          </button>
          <button
            type="button"
            onClick={() => onOpenExport('prompt')}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface-2)] py-2 text-[11px] font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            <Sparkles className="h-3 w-3 text-violet-400" />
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
                    <div className="flex items-center gap-1.5">
                      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${sev.dotClass}`} />
                      <span className="font-mono text-[10px] text-[var(--text-muted)]">
                        {fileBasename(f.filePath)}:{f.line}
                      </span>
                      <span
                        className={`rounded border px-1 py-0 font-mono text-[9px] ${src.badgeClass}`}
                      >
                        {src.label}
                      </span>
                    </div>
                    <div className="mt-1 line-clamp-2 text-xs font-medium text-[var(--text-primary)]">
                      {f.title}
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => onUnaccept(f.id)}
                    title="Gỡ khỏi danh sách đã chốt"
                    className="rounded p-1 text-[var(--text-muted)] opacity-60 transition-colors hover:bg-rose-500/15 hover:text-rose-400 group-hover:opacity-100"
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

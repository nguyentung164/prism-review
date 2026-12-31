import { Info, ScanLine } from 'lucide-react';
import { describeStack, type StaticCoverage } from '@prism/shared';

const COVERAGE_LEVEL: Record<StaticCoverage['languages'][number]['level'], string> = {
  compiler: 'Kiểu và cú pháp',
  syntax: 'Cú pháp',
  pattern: 'Theo mẫu',
  none: 'Chưa kiểm tra'
};

export function StaticCoveragePanel({ coverage }: { coverage: StaticCoverage }) {
  const languageCount = new Set(coverage.languages.map(({ language }) => language)).size;
  const fileCount = coverage.languages.reduce((count, { files }) => count + files, 0);

  return (
    <>
      <div className="flex shrink-0 items-center gap-2.5 border-b border-black/5 px-3.5 py-3 dark:border-white/8">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-violet-500/14 text-violet-700 dark:text-violet-300">
          <ScanLine aria-hidden="true" className="h-4 w-4" />
        </span>
        <div>
          <h2 className="text-xs font-semibold text-[var(--text-primary)]">Phạm vi kiểm tra tĩnh</h2>
          <p className="text-[11px] text-[var(--text-secondary)]">
            {languageCount} ngôn ngữ · {fileCount} file
          </p>
        </div>
      </div>

      <div tabIndex={0} className="min-h-0 space-y-3 overflow-y-auto overscroll-contain p-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-violet-500">
        <div className="overflow-hidden rounded-xl bg-[var(--bg-surface)]">
          <table className="w-full text-left text-[11px]">
            <thead className="bg-[var(--bg-surface-2)] text-[var(--text-secondary)]">
              <tr>
                <th scope="col" className="px-2.5 py-1.5 font-medium">Ngôn ngữ</th>
                <th scope="col" className="px-2 py-1.5 text-right font-medium">File</th>
                <th scope="col" className="px-2.5 py-1.5 font-medium">Mức kiểm tra</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-black/5 dark:divide-white/8">
              {coverage.languages.map(({ language, level, files, incomplete }) => (
                <tr key={`${language}-${level}`}>
                  <th scope="row" className="px-2.5 py-1.5 font-medium text-[var(--text-primary)]">
                    {language}
                  </th>
                  <td className="px-2 py-1.5 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                    {files}
                  </td>
                  <td className="px-2.5 py-1.5">
                    <span className={`inline-flex rounded-md px-1.5 py-0.5 font-medium ${
                      level === 'none'
                        ? 'bg-amber-500/14 text-amber-800 dark:text-amber-300'
                        : level === 'compiler'
                          ? 'bg-violet-500/14 text-violet-700 dark:text-violet-300'
                          : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)]'
                    }`}>
                      {COVERAGE_LEVEL[level]}
                    </span>
                    {!!incomplete && (
                      <div className="mt-0.5 text-amber-800 dark:text-amber-300">
                        {incomplete} file chưa đọc đầy đủ
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {!!coverage.projects?.length && (
          <section className="space-y-1.5">
            <h3 className="px-0.5 text-[11px] font-semibold text-[var(--text-secondary)]">Công nghệ theo dự án</h3>
            <ul className="divide-y divide-black/5 rounded-xl bg-[var(--bg-surface)] dark:divide-white/8">
              {coverage.projects.map((project) => (
                <li key={project.root} className="px-2.5 py-2 [overflow-wrap:anywhere]">
                  <div className="font-mono text-[11px] font-medium text-[var(--text-primary)]">
                    {project.root === '.' ? 'Gốc repo' : project.root}
                  </div>
                  <div className="mt-0.5 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                    {describeStack(project.stack)}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        {coverage.notes.length > 0 && (
          <section className="flex items-start gap-2 rounded-xl bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-800 dark:text-amber-300">
            <Info aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <div className="min-w-0 [overflow-wrap:anywhere]">
              <h3 className="font-semibold">Lưu ý khi kiểm tra</h3>
              <ul className="mt-0.5 space-y-1">
                {coverage.notes.map((note) => <li key={note}>{note}</li>)}
              </ul>
            </div>
          </section>
        )}
      </div>
    </>
  );
}

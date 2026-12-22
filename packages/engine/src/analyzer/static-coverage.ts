import type { CompilerCheckSummary, ParsedFileDiff, StaticCoverage } from '@prism/shared';
import type { LanguageReadState } from './language-rules.js';

type Level = StaticCoverage['languages'][number]['level'];

const LANGUAGE_BY_EXT: Record<string, string> = {
  ts: 'TypeScript', tsx: 'TypeScript', mts: 'TypeScript', cts: 'TypeScript',
  js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
  html: 'HTML', scss: 'CSS/SCSS', css: 'CSS/SCSS', less: 'CSS/SCSS', sass: 'CSS/SCSS',
  java: 'Java', py: 'Python', go: 'Go', cs: 'C#', php: 'PHP', rb: 'Ruby', rs: 'Rust',
  cpp: 'C/C++', cc: 'C/C++', cxx: 'C/C++', hpp: 'C/C++', c: 'C/C++', h: 'C/C++',
  sql: 'SQL', xml: 'XML',
  kt: 'Kotlin', kts: 'Kotlin', swift: 'Swift', scala: 'Scala', dart: 'Dart', vue: 'Vue', svelte: 'Svelte',
  groovy: 'Groovy', sh: 'Shell', bash: 'Shell', ps1: 'PowerShell', tf: 'Terraform', proto: 'Protobuf',
};

const RANK: Record<Level, number> = { compiler: 3, syntax: 2, pattern: 1, none: 0 };

/** Counts, per language and depth of checking, the files a reviewer would expect to be covered. */
export function buildStaticCoverage(
  files: ParsedFileDiff[],
  compiler: CompilerCheckSummary | undefined,
  states: Map<string, LanguageReadState>,
  notes: string[],
): StaticCoverage {
  const typeChecked = !!compiler?.ran && !compiler.error;
  const rows = new Map<string, StaticCoverage['languages'][number]>();
  for (const file of files) {
    if (file.status === 'deleted' || file.isBinary || file.isNoise) continue;
    const filePath = file.path.replace(/\\/g, '/').replace(/^\.\//, '');
    const ext = /\.([a-z0-9]+)$/i.exec(filePath)?.[1].toLowerCase() ?? '';
    const language = LANGUAGE_BY_EXT[ext];
    const state = states.get(filePath);
    if (!language || (ext === 'xml' && !state)) continue;
    let level: Level;
    if (!file.newContent) level = 'none';
    else if (language === 'TypeScript') level = typeChecked ? 'compiler' : 'syntax';
    else if (language === 'HTML' || language === 'JavaScript') level = 'syntax';
    else if (/^(?:CSS\/SCSS|SQL|XML)$/.test(language)) level = 'pattern';
    else level = state && state !== 'failed' ? 'syntax' : 'none';
    const key = `${language}|${level}`;
    const row = rows.get(key) ?? { language, files: 0, level };
    row.files++;
    if (state === 'partial' || state === 'failed') row.incomplete = (row.incomplete ?? 0) + 1;
    rows.set(key, row);
  }
  // TypeScript outside every tsconfig is parsed but never compiled.
  const compiled = rows.get('TypeScript|compiler');
  const outside = Math.min(compiler?.unconfiguredTsFiles ?? 0, compiled?.files ?? 0);
  if (compiled && outside > 0) {
    compiled.files -= outside;
    if (compiled.files === 0) rows.delete('TypeScript|compiler');
    rows.set('TypeScript|syntax', { language: 'TypeScript', files: outside, level: 'syntax' });
  }
  if (compiler?.dependencyDrift?.length) {
    notes = [
      ...notes,
      `Không kết luận lỗi biên dịch ở file dùng ${compiler.dependencyDrift.join(', ')} vì bản đã cài khác bản trong commit.`,
    ];
  }
  return {
    languages: [...rows.values()].sort((a, b) => b.files - a.files || RANK[b.level] - RANK[a.level]),
    notes,
  };
}

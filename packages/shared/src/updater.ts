export const GITHUB_RELEASES_URL = 'https://github.com/nguyentung164/prism-review/releases';
export const AUTO_UPDATE_INITIAL_DELAY_MS = 5_000;
export const AUTO_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const SKIPPED_VERSION_STORAGE_KEY = 'prismreview.updater.skippedVersion';

export type AppUpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'ready-to-restart'
  | 'installing'
  | 'error';

export interface AppUpdateProgress {
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
}

export type ReleaseNoteBlock =
  | { type: 'heading'; text: string }
  | { type: 'bullet'; text: string }
  | { type: 'paragraph'; text: string };

export type ReleaseNoteInlineSpan =
  | { kind: 'text'; value: string }
  | { kind: 'bold'; value: string }
  | { kind: 'code'; value: string };

export type UpdaterDownloadEventLike =
  | { event: 'Started'; data: { contentLength?: number } }
  | { event: 'Progress'; data: { chunkLength: number } }
  | { event: 'Finished' };

export function compareSemver(a: string, b: string): number {
  const parse = (v: string): { core: number[]; prerelease: string[] } => {
    const cleaned = v.trim().replace(/^v/i, '').split('+')[0] ?? '';
    const dashIdx = cleaned.indexOf('-');
    const coreStr = dashIdx >= 0 ? cleaned.slice(0, dashIdx) : cleaned;
    const preStr = dashIdx >= 0 ? cleaned.slice(dashIdx + 1) : '';
    const core = coreStr.split('.').map((part) => Number.parseInt(part, 10) || 0);
    const prerelease = preStr ? preStr.split('.').filter((part) => part.length > 0) : [];
    return { core, prerelease };
  };

  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.core.length, pb.core.length, 3);
  for (let i = 0; i < len; i += 1) {
    const diff = (pa.core[i] ?? 0) - (pb.core[i] ?? 0);
    if (diff !== 0) return diff;
  }

  // SemVer 2.0.0 §11.3: a release version has higher precedence than a pre-release (0.1.1-beta.1 < 0.1.1)
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;

  const preLen = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < preLen; i += 1) {
    const idA = pa.prerelease[i];
    const idB = pb.prerelease[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    if (idA === idB) continue;

    const numA = /^\d+$/.test(idA);
    const numB = /^\d+$/.test(idB);
    if (numA && numB) {
      const diff = Number.parseInt(idA, 10) - Number.parseInt(idB, 10);
      if (diff !== 0) return diff;
    } else if (numA !== numB) {
      // SemVer 2.0.0 §11.4.3: numeric identifiers always have lower precedence than non-numeric
      return numA ? -1 : 1;
    } else {
      return idA < idB ? -1 : 1;
    }
  }
  return 0;
}

export function buildReleaseTagUrl(version: string): string {
  const cleaned = version.trim().replace(/^v/i, '');
  if (!cleaned) return GITHUB_RELEASES_URL;
  return `${GITHUB_RELEASES_URL}/tag/v${encodeURIComponent(cleaned)}`;
}

export function isVersionSkipped(version: string, skippedVersion: string | null): boolean {
  if (!skippedVersion || !skippedVersion.trim()) return false;
  return compareSemver(version, skippedVersion) <= 0;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatReleaseDateVi(isoDate?: string, now: Date = new Date()): string | null {
  if (!isoDate || !isoDate.trim()) return null;
  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) return null;

  const sameLocalDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();

  if (sameLocalDay(parsed, now)) return 'Hôm nay';

  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (sameLocalDay(parsed, yesterday)) return 'Hôm qua';

  const dd = String(parsed.getDate()).padStart(2, '0');
  const mm = String(parsed.getMonth() + 1).padStart(2, '0');
  const yyyy = parsed.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

export function parseInlineMarkdown(text: string): ReleaseNoteInlineSpan[] {
  const spans: ReleaseNoteInlineSpan[] = [];
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      spans.push({ kind: 'text', value: text.slice(lastIndex, match.index) });
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      spans.push({ kind: 'bold', value: token.slice(2, -2) });
    } else if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
      spans.push({ kind: 'code', value: token.slice(1, -1) });
    } else {
      spans.push({ kind: 'text', value: token });
    }
    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) {
    spans.push({ kind: 'text', value: text.slice(lastIndex) });
  }

  return spans.length > 0 ? spans : [{ kind: 'text', value: text }];
}

export function parseReleaseNotes(markdown?: string): ReleaseNoteBlock[] {
  if (!markdown || !markdown.trim()) return [];
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const blocks: ReleaseNoteBlock[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^[-*_]{3,}$/.test(line)) continue;
    if (/^\*{0,2}Full Changelog\*{0,2}\s*:/i.test(line)) continue;

    const cleanText = line.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1');

    const headingMatch = cleanText.match(/^#{1,4}\s+(.+)$/);
    if (headingMatch && headingMatch[1]) {
      blocks.push({ type: 'heading', text: headingMatch[1].trim() });
      continue;
    }

    const bulletMatch = cleanText.match(/^(?:[-*•]|\d+\.)\s+(.+)$/);
    if (bulletMatch && bulletMatch[1]) {
      blocks.push({ type: 'bullet', text: bulletMatch[1].trim() });
      continue;
    }

    blocks.push({ type: 'paragraph', text: cleanText });
  }

  return blocks;
}

export function createDownloadProgressTracker(
  onProgress: (progress: AppUpdateProgress) => void,
  options?: { minIntervalMs?: number; now?: () => number }
): (event: UpdaterDownloadEventLike) => void {
  const minIntervalMs = options?.minIntervalMs ?? 80;
  const now = options?.now ?? (() => Date.now());
  let downloadedBytes = 0;
  let totalBytes: number | null = null;
  let lastEmitMs = -Infinity;
  let lastEmittedPercent: number | null = null;

  const calcPercent = (): number | null => {
    if (totalBytes === null || totalBytes <= 0) return null;
    return Math.min(100, Math.max(0, Math.round((downloadedBytes / totalBytes) * 100)));
  };

  return (ev: UpdaterDownloadEventLike) => {
    if (ev.event === 'Started') {
      downloadedBytes = 0;
      totalBytes =
        typeof ev.data.contentLength === 'number' && ev.data.contentLength > 0
          ? ev.data.contentLength
          : null;
      const percent = totalBytes !== null ? 0 : null;
      lastEmitMs = now();
      lastEmittedPercent = percent;
      onProgress({ downloadedBytes, totalBytes, percent });
      return;
    }

    if (ev.event === 'Progress') {
      const chunk = Math.max(0, ev.data.chunkLength || 0);
      downloadedBytes += chunk;
      const percent = calcPercent();
      const ts = now();
      const percentMoved = percent !== null && percent !== lastEmittedPercent;
      if (percentMoved || ts - lastEmitMs >= minIntervalMs) {
        lastEmitMs = ts;
        lastEmittedPercent = percent;
        onProgress({ downloadedBytes, totalBytes, percent });
      }
      return;
    }

    if (ev.event === 'Finished') {
      const finalTotal = totalBytes ?? (downloadedBytes > 0 ? downloadedBytes : null);
      const finalDownloaded = finalTotal ?? downloadedBytes;
      lastEmitMs = now();
      lastEmittedPercent = 100;
      onProgress({
        downloadedBytes: finalDownloaded,
        totalBytes: finalTotal,
        percent: 100
      });
    }
  };
}

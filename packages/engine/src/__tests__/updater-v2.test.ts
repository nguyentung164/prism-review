import { describe, expect, it } from 'vitest';
import {
  buildReleaseTagUrl,
  compareSemver,
  createDownloadProgressTracker,
  formatBytes,
  formatReleaseDateVi,
  isVersionSkipped,
  parseInlineMarkdown,
  parseReleaseNotes,
  type AppUpdateProgress
} from '@prism/shared';

describe('Auto-Update v2 utilities', () => {
  it('tracks determinate download progress with throttling and reaches 100% on Finished', () => {
    const events: AppUpdateProgress[] = [];
    let clock = 1000;
    const track = createDownloadProgressTracker((p) => events.push(p), {
      minIntervalMs: 80,
      now: () => clock
    });

    track({ event: 'Started', data: { contentLength: 1_000_000 } });
    // Tiny chunks inside 80ms that do not move percentage should be throttled
    clock = 1010;
    track({ event: 'Progress', data: { chunkLength: 1_000 } }); // 0%
    clock = 1020;
    track({ event: 'Progress', data: { chunkLength: 2_000 } }); // 0%
    // Percentage advances -> emitted immediately even inside 80ms
    clock = 1030;
    track({ event: 'Progress', data: { chunkLength: 247_000 } }); // 25%
    clock = 1040;
    track({ event: 'Progress', data: { chunkLength: 430_000 } }); // 68%
    clock = 1200;
    track({ event: 'Finished' });

    expect(events).toEqual([
      { downloadedBytes: 0, totalBytes: 1_000_000, percent: 0 },
      { downloadedBytes: 250_000, totalBytes: 1_000_000, percent: 25 },
      { downloadedBytes: 680_000, totalBytes: 1_000_000, percent: 68 },
      { downloadedBytes: 1_000_000, totalBytes: 1_000_000, percent: 100 }
    ]);
  });

  it('handles indeterminate downloads when contentLength is omitted', () => {
    const events: AppUpdateProgress[] = [];
    let clock = 0;
    const track = createDownloadProgressTracker((p) => events.push(p), {
      minIntervalMs: 50,
      now: () => clock
    });

    track({ event: 'Started', data: {} });
    clock = 10;
    track({ event: 'Progress', data: { chunkLength: 100_000 } }); // throttled (<50ms)
    clock = 60;
    track({ event: 'Progress', data: { chunkLength: 250_000 } }); // emitted
    clock = 90;
    track({ event: 'Finished' });

    expect(events).toEqual([
      { downloadedBytes: 0, totalBytes: null, percent: null },
      { downloadedBytes: 350_000, totalBytes: null, percent: null },
      { downloadedBytes: 350_000, totalBytes: 350_000, percent: 100 }
    ]);
  });

  it('skips equal/older versions but surfaces newer releases automatically', () => {
    expect(isVersionSkipped('0.1.5', null)).toBe(false);
    expect(isVersionSkipped('0.1.5', '0.1.5')).toBe(true);
    expect(isVersionSkipped('v0.1.5', '0.1.5')).toBe(true);
    expect(isVersionSkipped('0.1.4', '0.1.5')).toBe(true);
    expect(isVersionSkipped('0.1.6', '0.1.5')).toBe(false);
    expect(compareSemver('0.1.5', '0.1.5-rc.1')).toBeGreaterThan(0);
  });

  it('parses markdown release notes cleanly and strips GitHub boilerplate lines', () => {
    const md = [
      '## Có gì mới trong v0.1.5',
      '- **Auto-Update v2**: tải nền với thanh `%` và chữ ký `minisign`.',
      '* Sửa lỗi [Windows Engine](https://github.com/nguyentung164/prism-review/pull/42)',
      '---',
      '**Full Changelog**: https://github.com/nguyentung164/prism-review/compare/v0.1.4...v0.1.5'
    ].join('\n');

    const blocks = parseReleaseNotes(md);
    expect(blocks).toEqual([
      { type: 'heading', text: 'Có gì mới trong v0.1.5' },
      {
        type: 'bullet',
        text: '**Auto-Update v2**: tải nền với thanh `%` và chữ ký `minisign`.'
      },
      { type: 'bullet', text: 'Sửa lỗi Windows Engine' }
    ]);

    expect(parseInlineMarkdown(blocks[1]!.text)).toEqual([
      { kind: 'bold', value: 'Auto-Update v2' },
      { kind: 'text', value: ': tải nền với thanh ' },
      { kind: 'code', value: '%' },
      { kind: 'text', value: ' và chữ ký ' },
      { kind: 'code', value: 'minisign' },
      { kind: 'text', value: '.' }
    ]);
  });

  it('formats byte sizes, release tag URLs, and Vietnamese release dates accurately', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(340 * 1024)).toBe('340 KB');
    expect(formatBytes(50.4 * 1024 * 1024)).toBe('50.4 MB');

    expect(buildReleaseTagUrl('0.1.5')).toBe(
      'https://github.com/nguyentung164/prism-review/releases/tag/v0.1.5'
    );
    expect(buildReleaseTagUrl('v0.1.5')).toBe(
      'https://github.com/nguyentung164/prism-review/releases/tag/v0.1.5'
    );

    const refNow = new Date(2026, 11, 9, 15, 30, 0);
    expect(formatReleaseDateVi(new Date(2026, 11, 9, 9, 0, 0).toISOString(), refNow)).toBe(
      'Hôm nay'
    );
    expect(formatReleaseDateVi(new Date(2026, 11, 8, 18, 0, 0).toISOString(), refNow)).toBe(
      'Hôm qua'
    );
    expect(formatReleaseDateVi(new Date(2026, 11, 1, 10, 0, 0).toISOString(), refNow)).toBe(
      '01/12/2026'
    );
    expect(formatReleaseDateVi('not-a-date', refNow)).toBeNull();
  });
});

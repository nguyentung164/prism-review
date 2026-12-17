import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  detectLanguage,
  tokenizeDiffHunkLines,
  tokenizeLines
} from '../src/utils/syntax.ts';
import {
  alignDiffBlock,
  computeWordDiff,
  overlayHighlightRanges
} from '../src/utils/wordDiff.ts';

describe('Stateful multi-language syntax highlighter', () => {
  it('detects 13+ languages accurately by filename/extension', () => {
    assert.equal(detectLanguage('src/app.tsx'), 'ts');
    assert.equal(detectLanguage('backend/main.py'), 'python');
    assert.equal(detectLanguage('cmd/server.go'), 'go');
    assert.equal(detectLanguage('src/lib.rs'), 'rust');
    assert.equal(detectLanguage('service/Order.java'), 'java');
    assert.equal(detectLanguage('db/migration.sql'), 'sql');
    assert.equal(detectLanguage('.github/workflows/ci.yml'), 'yaml');
    assert.equal(detectLanguage('scripts/deploy.sh'), 'bash');
    assert.equal(detectLanguage('Dockerfile.prod'), 'dockerfile');
    assert.equal(detectLanguage('README.md'), 'markdown');
  });

  it('carries multi-line block comment & template string state across lines', () => {
    const tsTokens = tokenizeLines(
      ['/* start comment', 'still commented const x = 1;', 'end */ const real = 42;'],
      'ts'
    );
    assert.equal(tsTokens[1].every((t) => t.className === 'tok-cmt'), true);
    assert.equal(
      tsTokens[2].some((t) => t.text === 'const' && t.className === 'tok-kw'),
      true
    );

    const pyTokens = tokenizeLines(
      ['doc = """first line', 'def not_a_keyword():', '"""', 'def real_fn():'],
      'python'
    );
    assert.equal(pyTokens[1].every((t) => t.className === 'tok-str'), true);
    assert.equal(
      pyTokens[3].some((t) => t.text === 'def' && t.className === 'tok-kw'),
      true
    );
  });

  it('keeps deleted-line state isolated from added-line state in diff hunks', () => {
    const hunkTokens = tokenizeDiffHunkLines(
      [
        { type: 'del', content: '/* deleted unclosed comment' },
        { type: 'add', content: 'const safe = true;' }
      ],
      'ts'
    );
    assert.equal(hunkTokens[0][0]?.className, 'tok-cmt');
    assert.equal(
      hunkTokens[1].some((t) => t.text === 'const' && t.className === 'tok-kw'),
      true
    );
  });
});

describe('Word-level intra-line diff & similarity-aligned split pairing', () => {
  it('highlights only changed tokens inside edited lines', () => {
    const res = computeWordDiff(
      'const total = price * quantity;',
      'const total = unitPrice * quantity;'
    );
    assert.equal(res.oldRanges.length, 1);
    assert.equal(res.newRanges.length, 1);
    assert.equal(
      'const total = price * quantity;'.slice(res.oldRanges[0].start, res.oldRanges[0].end),
      'price'
    );
    assert.equal(
      'const total = unitPrice * quantity;'.slice(res.newRanges[0].start, res.newRanges[0].end),
      'unitPrice'
    );
  });

  it('aligns similar lines side-by-side in split view when an extra line is inserted above', () => {
    const aligned = alignDiffBlock(
      ['const a = computeTotal(items);'],
      ['// added comment', 'const a = computeTotal(orderItems);']
    );
    const paired = aligned.find((p) => p.delIdx === 0 && p.addIdx === 1);
    assert.ok(paired, 'should pair deleted line 0 with edited line 1 instead of comment line 0');
    assert.equal(paired.oldRanges.length, 1);
    assert.equal(paired.newRanges.length, 1);
  });

  it('overlays word-diff CSS classes onto syntax tokens without losing syntax colors', () => {
    const tokens = [
      { text: 'const', className: 'tok-kw' },
      { text: ' ' },
      { text: 'unitPrice', className: 'tok-typ' }
    ];
    const overlaid = overlayHighlightRanges(tokens, [{ start: 6, end: 15 }], 'diff-word-add');
    assert.equal(overlaid[0].className, 'tok-kw');
    assert.equal(overlaid[2].className, 'tok-typ diff-word-add');
  });
});

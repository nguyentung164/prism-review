// Convert only the selected acceptance field. No network access, no ticket descriptions or comments.
import { readFileSync } from 'node:fs';

const [file, field = 'acceptanceCriteria'] = process.argv.slice(2);
if (!file || !/^(acceptanceCriteria|Acceptance Criteria|customfield_\d+)$/.test(field)) {
  throw Error('Usage: node scripts/jira-criteria.mjs export.json [customfield_12345]');
}
const data = JSON.parse(readFileSync(file, 'utf8'));
function plain(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(plain).join('\n');
  if (value?.type === 'text') return value.text;
  if (value?.type === 'hardBreak') return '\n';
  if (!['doc','paragraph','bulletList','orderedList','listItem'].includes(value?.type)) {
    throw Error('Unsupported acceptance criteria format. Export plain text or ADF paragraphs/lists.');
  }
  return value.content?.map(plain).join(value.type === 'paragraph' ? '' : '\n') ?? '';
}
const lines = new Set();
for (const issue of data.issues ?? (Array.isArray(data) ? data : [data])) {
  const value = (issue.fields ?? issue)[field];
  if (!value) continue;
  if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(issue.key)) throw Error('Invalid issue key');
  for (const part of plain(value).split(/\r?\n/)) {
    const text = part.replace(/^\s*[-*•]\s+/, '').replace(/\s+/g,' ').trim();
    if (!text) continue;
    if (text.length < 12 || text.length > 300 || text.endsWith('...')) throw Error('Review criterion length for ' + issue.key);
    lines.add('- [AC ' + issue.key + '] ' + text);
  }
}
if (!lines.size) throw Error('No acceptance criteria found for the selected field');
process.stdout.write([...lines].join('\n') + '\n');

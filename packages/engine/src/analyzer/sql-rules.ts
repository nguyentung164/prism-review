import type { Hit } from './language-rules.js';

interface Token {
  text: string;
  line: number;
  /** A two-way SQL bind comment (`/* name *\/`) sits directly before this sample value. */
  bound: boolean;
}

/** Splits SQL into words and symbols; strings become one token and comments disappear. */
export function tokenize(sql: string): { tokens: Token[]; embeds: Array<{ text: string; line: number }> } {
  const tokens: Token[] = [];
  const embeds: Array<{ text: string; line: number }> = [];
  const re = /(--[^\n]*)|(\/\*[\s\S]*?\*\/)|('(?:[^']|'')*')|("(?:[^"]|"")*"|`[^`]*`|\[[\w $]+\])|(<>|!=|<=|>=|:=|[A-Za-z_@#$\u0080-\uffff][\w@#$.\u0080-\uffff]*|\d[\w.]*|\S)|(\s+)/g;
  let line = 1;
  let bindEnd = -1;
  for (const m of sql.matchAll(re)) {
    const text = m[0];
    if (m[2]) {
      const body = text.slice(2, -2);
      if (/^#(?!\s*["'][^"']*["']\s*$)/.test(body)) embeds.push({ text: body.slice(1).trim(), line });
      if (!/^[%+*]/.test(body)) bindEnd = m.index + text.length;
    } else if (!m[1] && !m[6]) {
      tokens.push({ text, line, bound: bindEnd === m.index });
    }
    for (const ch of text) if (ch === '\n') line++;
  }
  return { tokens, embeds };
}

const CONDITION_START = /^(?:where|on|having|when|by)$/i;
const CONDITION_END = /^(?:set|then|else|select|from|group|order|returning|declare|as|default|into|returns|call|exec|execute|limit|union|update|insert|delete)$/i;

export function scanSql(sql: string): Hit[] {
  const hits: Hit[] = [];
  const { tokens, embeds } = tokenize(sql);
  const words = tokens.map((t) => t.text.toLowerCase());

  // SQL Server can be told to treat `= NULL` as `IS NULL`.
  if (!/\bset\s+ansi_nulls\s+off\b/i.test(sql)) {
    const stack: boolean[] = [];
    let inCondition = false;
    for (let i = 0; i < tokens.length; i++) {
      const word = words[i];
      if (word === '(') stack.push(inCondition);
      else if (word === 'case' || word === 'begin') {
        stack.push(inCondition);
        inCondition = false;
      } else if (word === ')' || word === 'end') inCondition = stack.pop() ?? false;
      else if (word === ';') {
        inCondition = false;
        stack.length = 0;
      } else if (word === 'on' && /^(?:update|delete|conflict|duplicate)$/.test(words[i + 1] ?? '')) {
        inCondition = false;
      } else if (CONDITION_START.test(word)) inCondition = true;
      else if (CONDITION_END.test(word)) inCondition = false;
      if (!inCondition || !/^(?:=|<>|!=)$/.test(word) || words[i + 1] !== 'null' || tokens[i + 1].bound) continue;
      const isEqual = word === '=';
      hits.push({
        ruleId: 'sql-null-comparison',
        line: tokens[i].line,
        severity: 'high',
        title: `\`${tokens[i].text} NULL\` không bao giờ đúng`,
        message: `Trong SQL so sánh với NULL luôn cho kết quả "không biết", nên điều kiện \`${tokens[i - 1]?.text ?? ''} ${tokens[i].text} NULL\` không khớp dòng nào. Hãy dùng \`${isEqual ? 'IS NULL' : 'IS NOT NULL'}\`.`,
        text: `${tokens[i - 1]?.text} ${word} null`,
      });
    }
  }

  // UPDATE/DELETE that starts a statement and never filters.
  let start = 0;
  for (let i = 0; i <= tokens.length; i++) {
    if (i < tokens.length && words[i] !== ';') continue;
    const statement = words.slice(start, i);
    const isUpdate = statement[0] === 'update' && statement.slice(2, 5).includes('set');
    const isDelete = statement[0] === 'delete' && statement[1] === 'from';
    if ((isUpdate || isDelete) && !statement.some((w) => /^(?:where|join|using|limit|go)$/.test(w))) {
      const table = tokens[start + (isUpdate ? 1 : 2)]?.text ?? '';
      hits.push({
        ruleId: 'sql-unbounded-write',
        line: tokens[start].line,
        severity: 'medium',
        advisory: true,
        title: `\`${isUpdate ? 'UPDATE' : 'DELETE'}\` không có \`WHERE\``,
        message: `Câu lệnh này tác động lên toàn bộ dòng của \`${table}\`. Nếu đó là chủ ý thì bỏ qua; nếu không, hãy thêm điều kiện.`,
        text: statement.join(' '),
      });
    }
    start = i + 1;
  }

  for (const embed of embeds) hits.push(rawEmbed('doma-raw-embed', `/*# ${embed.text} */`, embed.line));
  return hits;
}

function rawEmbed(ruleId: string, shown: string, line: number): Hit {
  return {
    ruleId,
    line,
    severity: 'low',
    advisory: true,
    title: 'Giá trị được chèn thẳng vào câu SQL',
    message: `\`${shown}\` ghép nguyên văn vào câu SQL chứ không đi qua tham số. Chỉ an toàn khi giá trị do server chọn từ danh sách cố định, không phải chữ người dùng nhập.`,
    text: shown,
  };
}

/** MyBatis mapper: `${x}` is pasted as text while `#{x}` is a parameter. */
export function scanMapperXml(xml: string): Hit[] {
  const hits: Hit[] = [];
  if (!/<mapper\s+namespace/.test(xml)) return hits;
  const text = xml.replace(/<!--[\s\S]*?-->/g, (c) => c.replace(/[^\n]/g, ' '));
  text.split('\n').forEach((line, i) => {
    for (const m of line.matchAll(/\$\{\s*([\w.]+)[^}]*\}/g)) hits.push(rawEmbed('mybatis-raw-embed', `\${${m[1]}}`, i + 1));
  });
  return hits;
}

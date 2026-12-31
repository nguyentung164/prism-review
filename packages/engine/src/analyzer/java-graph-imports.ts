import type { AngularUnit } from '@prism/shared';

const JAVA_TEST_PATH = /(?:^|\/)src\/test\/|(?:Tests?|IT|Spec)\.java$/i;

export function isJavaTestPath(filePath: string): boolean {
  return JAVA_TEST_PATH.test(filePath.replace(/\\/g, '/'));
}

/** Read explicit imports from the package/import section. Stop at the first declaration or annotation. */
function javaPreamble(source: string): { packageName?: string; imports: string[] } {
  const result: { packageName?: string; imports: string[] } = { imports: [] };
  const trivia = /(?:\s+|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)+/y;
  const directive = /(package|import)\s+(?:(static)\s+)?([\w$]+(?:\s*\.\s*[\w$]+)*(?:\s*\.\s*\*)?)\s*;/y;
  let offset = 0;
  while (offset < source.length) {
    trivia.lastIndex = offset;
    const tokenStart = trivia.exec(source) ? trivia.lastIndex : offset;
    directive.lastIndex = tokenStart;
    const match = directive.exec(source);
    if (!match) break;
    offset = directive.lastIndex;
    const [, kind, isStatic, rawName] = match;
    const name = rawName.replace(/\s/g, '');
    if (kind === 'package') {
      result.packageName = name;
    } else if (isStatic) {
      result.imports.push(name.slice(0, name.lastIndexOf('.')));
    } else if (!name.endsWith('.*')) {
      result.imports.push(name);
    }
  }
  return result;
}

/** Explicit Java imports between files changed in the PR. Ambiguous fully qualified names are skipped. */
export function collectJavaGraphImports(units: AngularUnit[]): Map<string, Set<string>> {
  const typeOwners = new Map<string, Set<string>>();
  const importedTypes = new Map<string, Set<string>>();
  for (const unit of units) {
    for (const file of unit.files) {
      const name = file.path.split(/[\\/]/).pop()?.match(/^([\w$]+)\.java$/i)?.[1];
      if (!name || !file.newContent || file.status === 'deleted' || file.isBinary || isJavaTestPath(file.path)) continue;
      const { packageName, imports } = javaPreamble(file.newContent);
      if (packageName) {
        const qualifiedName = `${packageName}.${name}`;
        const owners = typeOwners.get(qualifiedName) ?? new Set<string>();
        owners.add(unit.id);
        typeOwners.set(qualifiedName, owners);
      }
      const names = importedTypes.get(unit.id) ?? new Set<string>();
      for (const imported of imports) names.add(imported);
      if (names.size > 0) importedTypes.set(unit.id, names);
    }
  }

  const edges = new Map<string, Set<string>>();
  for (const [source, imports] of importedTypes) {
    const targets = new Set<string>();
    for (const name of imports) {
      const owners = typeOwners.get(name);
      if (owners?.size !== 1) continue;
      for (const target of owners) {
        if (target !== source) targets.add(target);
      }
    }
    if (targets.size > 0) edges.set(source, targets);
  }
  return edges;
}

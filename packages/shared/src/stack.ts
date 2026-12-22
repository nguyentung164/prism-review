import type { ReviewRule, StackEntry } from './types.js';

/** True when the rule was written for this stack, or for no stack in particular. */
export function ruleFitsStack(rule: Pick<ReviewRule, 'requires'>, stack: StackEntry[] | undefined): boolean {
  if (!rule.requires?.length) return true;
  return rule.requires.some((need) => {
    const entry = stack?.find((s) => s.id === need.stack);
    if (!entry) return false;
    const major = Number.parseInt(entry.version ?? '', 10);
    // A framework whose version is not declared still counts as that framework.
    if (!Number.isFinite(major)) return true;
    return major >= (need.min ?? 0) && major <= (need.max ?? Infinity);
  });
}

/** `Java 25, Spring Boot 4.2.0, Doma 3.15.0` */
export function describeStack(stack: StackEntry[]): string {
  // `Spring Boot` already says `Spring`; keep the entry only when it adds a version.
  const implied = (e: StackEntry): boolean => e.id === 'spring' && !e.version && stack.some((s) => s.id === 'spring-boot');
  return stack
    .filter((e) => !implied(e))
    .map((e) => (e.version ? `${e.name} ${e.version}` : e.name))
    .join(', ');
}

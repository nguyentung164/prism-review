import type { AngularUnit, Finding, FindingSeverity } from '@prism/shared';
import {
  matchesFilterTab,
  matchesSelectedSeverities,
  sortFindingsDeterministic,
  type ReviewCategorySelection
} from './format';

export function matchesFindingDecisionFilter(
  finding: Finding,
  onlyPendingFindings: boolean
): boolean {
  return !onlyPendingFindings || finding.decision === 'pending';
}

export interface FindingStepTarget {
  kind: 'found';
  unitId: string;
  unitName: string;
  filePath: string;
  findingId: string;
  switchedUnit: boolean;
  switchedFile: boolean;
  pendingOnly: boolean;
}

export type FindingStepResult =
  | FindingStepTarget
  | { kind: 'only-pending-remaining'; findingId: string }
  | { kind: 'all-resolved' }
  | { kind: 'none' };

export interface ResolveNextFindingStepParams {
  direction: 1 | -1;
  findings: readonly Finding[];
  visibleOrderedUnits: readonly AngularUnit[];
  currentUnit: AngularUnit | null;
  currentFilePath: string | null;
  focusedFindingId: string | null;
  selectedCategories: ReviewCategorySelection;
  selectedSeverities: FindingSeverity[];
  onlyPendingFindings: boolean;
  changedFilesSet?: ReadonlySet<string> | null;
}

function getEffectiveUnitFiles(
  unit: AngularUnit,
  changedFilesSet?: ReadonlySet<string> | null
) {
  if (!changedFilesSet || changedFilesSet.size === 0) return unit.files;
  const filtered = unit.files.filter((f) => changedFilesSet.has(f.path));
  return filtered.length > 0 ? filtered : unit.files;
}

/**
 * Smart cross-file & cross-unit finding navigation (`n`/`p` and `<`/`>` stepper).
 *
 * Always prioritizes unreviewed (`pending`) findings first across:
 *   1. Remaining lines in the current file (skipping already-resolved / same-rule-resolved findings)
 *   2. Subsequent files in the same unit
 *   3. Subsequent units in `visibleOrderedUnits` (wrapping around)
 *   4. Earlier/later wrap-around files in the current unit
 *   5. Wrap-around findings in the current file
 *
 * If zero pending findings remain anywhere in the active filter scope:
 * - When `onlyPendingFindings` is ON, returns `all-resolved` so the UI can inform the user.
 * - When `onlyPendingFindings` is OFF, falls back cleanly to stepping through all findings.
 */
export function resolveNextFindingStep({
  direction,
  findings,
  visibleOrderedUnits,
  currentUnit,
  currentFilePath,
  focusedFindingId,
  selectedCategories,
  selectedSeverities,
  onlyPendingFindings,
  changedFilesSet
}: ResolveNextFindingStepParams): FindingStepResult {
  const activeChangedSet =
    changedFilesSet && changedFilesSet.size > 0 ? changedFilesSet : null;

  const matchesBaseScope = (f: Finding): boolean =>
    !f.shadow &&
    matchesFilterTab(f, selectedCategories) &&
    matchesSelectedSeverities(f, selectedSeverities) &&
    (!activeChangedSet || activeChangedSet.has(f.filePath));

  const getFileFindings = (
    unitId: string,
    filePath: string,
    requirePending: boolean
  ): Finding[] =>
    findings
      .filter(
        (f) =>
          f.unitId === unitId &&
          f.filePath === filePath &&
          matchesBaseScope(f) &&
          (!requirePending || f.decision === 'pending')
      )
      .sort(sortFindingsDeterministic);

  const findInUnitFiles = (
    unit: AngularUnit,
    candidateFiles: AngularUnit['files'],
    requirePending: boolean,
    switchedUnit: boolean,
    switchedFile: boolean
  ): FindingStepTarget | null => {
    for (const file of candidateFiles) {
      const matches = getFileFindings(unit.id, file.path, requirePending);
      if (matches.length > 0) {
        const chosen = direction === 1 ? matches[0] : matches[matches.length - 1];
        return {
          kind: 'found',
          unitId: unit.id,
          unitName: unit.name,
          filePath: file.path,
          findingId: chosen.id,
          switchedUnit,
          switchedFile,
          pendingOnly: requirePending
        };
      }
    }
    return null;
  };

  const findTarget = (requirePending: boolean): FindingStepTarget | null => {
    const currentFileAll =
      currentUnit && currentFilePath
        ? getFileFindings(currentUnit.id, currentFilePath, false)
        : [];
    const curIdx =
      focusedFindingId !== null
        ? currentFileAll.findIndex((f) => f.id === focusedFindingId)
        : -1;

    // 1. Strictly forward/backward inside current file (using full-list index so position
    //    is preserved even when the focused finding was just resolved!)
    if (currentUnit && currentFilePath && currentFileAll.length > 0) {
      if (curIdx >= 0) {
        const slice =
          direction === 1
            ? currentFileAll.slice(curIdx + 1)
            : [...currentFileAll.slice(0, curIdx)].reverse();
        const nextInFile = slice.find((f) => !requirePending || f.decision === 'pending');
        if (nextInFile) {
          return {
            kind: 'found',
            unitId: currentUnit.id,
            unitName: currentUnit.name,
            filePath: currentFilePath,
            findingId: nextInFile.id,
            switchedUnit: false,
            switchedFile: false,
            pendingOnly: requirePending
          };
        }
      } else {
        const ordered = direction === 1 ? currentFileAll : [...currentFileAll].reverse();
        const firstInFile = ordered.find((f) => !requirePending || f.decision === 'pending');
        if (firstInFile) {
          return {
            kind: 'found',
            unitId: currentUnit.id,
            unitName: currentUnit.name,
            filePath: currentFilePath,
            findingId: firstInFile.id,
            switchedUnit: false,
            switchedFile: false,
            pendingOnly: requirePending
          };
        }
      }
    }

    // 2. Subsequent/previous files inside the SAME unit
    const activeUnitFiles = currentUnit
      ? getEffectiveUnitFiles(currentUnit, activeChangedSet)
      : [];
    const curFileIdx =
      currentFilePath !== null
        ? activeUnitFiles.findIndex((f) => f.path === currentFilePath)
        : -1;

    if (currentUnit && activeUnitFiles.length > 1 && curFileIdx >= 0) {
      const candidateFiles =
        direction === 1
          ? activeUnitFiles.slice(curFileIdx + 1)
          : [...activeUnitFiles.slice(0, curFileIdx)].reverse();
      const hit = findInUnitFiles(currentUnit, candidateFiles, requirePending, false, true);
      if (hit) return hit;
    }

    // 3. Jump across other units in visibleOrderedUnits (wrapping around)
    if (visibleOrderedUnits.length > 0) {
      const curUnitIdx = currentUnit
        ? visibleOrderedUnits.findIndex((u) => u.id === currentUnit.id)
        : -1;
      const orderedCandidateUnits =
        curUnitIdx >= 0
          ? direction === 1
            ? [
                ...visibleOrderedUnits.slice(curUnitIdx + 1),
                ...visibleOrderedUnits.slice(0, curUnitIdx)
              ]
            : [
                ...[...visibleOrderedUnits.slice(0, curUnitIdx)].reverse(),
                ...[...visibleOrderedUnits.slice(curUnitIdx + 1)].reverse()
              ]
          : direction === 1
            ? visibleOrderedUnits.filter((u) => u.id !== currentUnit?.id)
            : [...visibleOrderedUnits.filter((u) => u.id !== currentUnit?.id)].reverse();

      for (const candidateUnit of orderedCandidateUnits) {
        const unitFiles = getEffectiveUnitFiles(candidateUnit, activeChangedSet);
        const orderedFiles = direction === 1 ? unitFiles : [...unitFiles].reverse();
        const hit = findInUnitFiles(candidateUnit, orderedFiles, requirePending, true, true);
        if (hit) return hit;

        // Defensive fallback for findings attached to candidateUnit whose path isn't in unitFiles
        const fallbackMatches = findings
          .filter(
            (f) =>
              f.unitId === candidateUnit.id &&
              matchesBaseScope(f) &&
              (!requirePending || f.decision === 'pending')
          )
          .sort(sortFindingsDeterministic);
        if (fallbackMatches.length > 0) {
          const chosen =
            direction === 1
              ? fallbackMatches[0]
              : fallbackMatches[fallbackMatches.length - 1];
          return {
            kind: 'found',
            unitId: candidateUnit.id,
            unitName: candidateUnit.name,
            filePath: chosen.filePath,
            findingId: chosen.id,
            switchedUnit: true,
            switchedFile: true,
            pendingOnly: requirePending
          };
        }
      }
    }

    // 4. Wrap around to other files inside the SAME unit
    if (currentUnit && activeUnitFiles.length > 1 && curFileIdx >= 0) {
      const wrapFiles =
        direction === 1
          ? activeUnitFiles.slice(0, curFileIdx)
          : [...activeUnitFiles.slice(curFileIdx + 1)].reverse();
      const hit = findInUnitFiles(currentUnit, wrapFiles, requirePending, false, true);
      if (hit) return hit;
    }

    // 5. Wrap around inside the CURRENT file (excluding the already-focused finding)
    if (currentUnit && currentFilePath && curIdx >= 0) {
      const wrapSlice =
        direction === 1
          ? currentFileAll.slice(0, curIdx)
          : [...currentFileAll.slice(curIdx + 1)].reverse();
      const wrapped = wrapSlice.find(
        (f) => f.id !== focusedFindingId && (!requirePending || f.decision === 'pending')
      );
      if (wrapped) {
        return {
          kind: 'found',
          unitId: currentUnit.id,
          unitName: currentUnit.name,
          filePath: currentFilePath,
          findingId: wrapped.id,
          switchedUnit: false,
          switchedFile: false,
          pendingOnly: requirePending
        };
      }
    }

    return null;
  };

  // Always prioritize pending findings first — never step onto already-resolved / same-rule-resolved
  // findings while any unreviewed finding still exists!
  const pendingTarget = findTarget(true);
  if (pendingTarget) return pendingTarget;

  // Check whether the currently focused finding is itself the sole remaining pending finding in scope
  if (currentUnit && currentFilePath && focusedFindingId) {
    const focused = findings.find(
      (f) =>
        f.id === focusedFindingId &&
        f.unitId === currentUnit.id &&
        f.filePath === currentFilePath &&
        matchesBaseScope(f) &&
        f.decision === 'pending'
    );
    if (focused) {
      return { kind: 'only-pending-remaining', findingId: focused.id };
    }
  }

  if (onlyPendingFindings) {
    return { kind: 'all-resolved' };
  }

  const anyTarget = findTarget(false);
  if (anyTarget) return anyTarget;

  return { kind: 'none' };
}

import path from 'node:path';
import type { ArchifyDiagramBundle, ReviewRun } from '@prism/shared';
import { buildArchitectureGraph } from './architecture-graph.js';

/**
 * Lean single-source Archify bundle builder.
 * Returns the canonical Architecture & Blast-Radius graph without dead Sequence / Before-After
 * regex diagrams or inline ES5 HTML SPA bloat.
 */
export function buildArchifyBundle(run: ReviewRun): ArchifyDiagramBundle {
  const architecture = run.architectureGraph ?? buildArchitectureGraph(run);

  return {
    generatedAt: new Date().toISOString(),
    runId: run.id,
    prTitle: run.pr?.title || run.pr?.headRef || run.id,
    repoName: run.repoName || path.basename(run.repoPath || '') || 'prism-repo',
    architecture,
    sequence: {
      participants: [],
      steps: [],
      mermaid: '',
    },
    beforeAfter: {
      items: [],
      summary: {
        added: 0,
        modified: 0,
        removed: 0,
        brokenExternal: 0,
        circularPairs: 0,
      },
      mermaid: '',
    },
    validation: {
      valid: true,
      score: 100,
      edgeCrossingsEstimate: 0,
      labelOverlapCount: 0,
      issues: [],
    },
  };
}

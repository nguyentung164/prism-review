// ============================================================================
// JSON Schemas for Structured CLI Output (Claude Code --json-schema & Codex --output-schema)
// ============================================================================

export const AI_REVIEW_BATCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['findings', 'unitSummary'],
  properties: {
    unitSummary: {
      type: 'string',
      description: 'Brief 1-2 sentence architectural summary of what this batch of Angular changes does.'
    },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'filePath',
          'line',
          'category',
          'severity',
          'ruleId',
          'title',
          'message',
          'suggestion',
          'evidenceQuote',
          'confidence'
        ],
        properties: {
          filePath: {
            type: 'string',
            description: 'Exact relative file path from the provided diff.'
          },
          line: {
            type: 'integer',
            minimum: 1,
            description: 'Exact line number in the NEW version of the file (RIGHT side of diff).'
          },
          endLine: {
            type: 'integer',
            minimum: 1
          },
          category: {
            type: 'string',
            enum: ['duplicate', 'structure', 'consistency', 'ai-logic', 'security']
          },
          severity: {
            type: 'string',
            enum: ['critical', 'high', 'medium', 'low']
          },
          ruleId: {
            type: 'string',
            description: 'Rule ID from the provided ruleset or "ai-logic" / "security".'
          },
          title: {
            type: 'string',
            description: 'Concise Vietnamese/English issue headline (max 90 chars).'
          },
          message: {
            type: 'string',
            description: 'Clear explanation of WHY this breaks project standards or causes a bug, referencing exact symbols.'
          },
          suggestion: {
            type: 'string',
            description: 'Concrete fix or replacement code snippet / shared file to import.'
          },
          issueKind: {
            type: 'string', enum: ['boundary', 'guard', 'nullability', 'other'],
            description: 'Use boundary for an incorrect threshold, guard for branch eligibility, nullability for a missing null check.'
          },
          removedQuote: {
            type: 'string',
            description: 'When the defect exists because a line was deleted, the exact text of that deleted (-) line. Empty otherwise.'
          },
          contractQuote: {
            type: 'string',
            description: 'For business-policy guard or boundary findings, quote a separate line from this diff showing the expected behavior. Empty if not available.'
          },
          evidenceQuote: {
            type: 'string',
            description: 'Exact verbatim substring (>= 8 chars) copied directly from the offending line in the provided diff hunk.'
          },
          confidence: {
            type: 'number',
            minimum: 0,
            maximum: 1
          }
        }
      }
    }
  }
} as const;

export const COMPILE_RULE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['rule', 'explanation'],
  properties: {
    explanation: {
      type: 'string',
      description: 'Short explanation of whether this rule can be enforced deterministically (regex/AST) or needs a scoped AI auditor.'
    },
    rule: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'name', 'description', 'engine', 'category', 'severity', 'globs'],
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        description: { type: 'string' },
        engine: {
          type: 'string',
          enum: ['ast-regex', 'ast-grep', 'structure', 'ai-scoped']
        },
        category: {
          type: 'string',
          enum: ['duplicate', 'structure', 'consistency', 'ast', 'ai-logic', 'security']
        },
        severity: {
          type: 'string',
          enum: ['critical', 'high', 'medium', 'low']
        },
        globs: {
          type: 'array',
          items: { type: 'string' }
        },
        excludeGlobs: {
          type: 'array',
          items: { type: 'string' }
        },
        pattern: { type: 'string' },
        astGrepLanguage: {
          type: 'string',
          enum: ['typescript', 'tsx', 'javascript', 'html', 'css']
        },
        fixPattern: { type: 'string' },
        allowedPaths: {
          type: 'array',
          items: { type: 'string' }
        },
        disallowedPaths: {
          type: 'array',
          items: { type: 'string' }
        },
        triggers: {
          type: 'array',
          items: { type: 'string' }
        },
        promptInstruction: { type: 'string' },
        mustMatch: { type: 'array', items: { type: 'string' } },
        mustNotMatch: { type: 'array', items: { type: 'string' } },
        goodExample: { type: 'string' },
        badExample: { type: 'string' }
      }
    }
  }
} as const;

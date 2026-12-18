/**
 * Shared ledger and finding constants used by decisions, reports, and HTML renderers.
 */

export const DECISIONS_ARTIFACT = {
  id: 'decisions',
  file: '.ptal/decisions.jsonl',
  kind: 'jsonl',
  scope: 'repo',
  appendOnly: true,
};

export const DECISION_FIELDS = [
  'id',
  'fingerprint',
  'verdict',
  'reason',
  'rationale',
  'evidence',
  'advocate_position',
  'decided_by',
  'run_id',
  'commit',
  'code_refs',
  'reopen_if',
  'date',
];

export const VERDICTS = ['accept', 'accept-modified', 'reject', 'defer-human', 'needs-evidence'];

export const FILTER_REASONS = ['by-design', 'graceful-fault', 'nitpick', 'edge-case', 'no-evidence'];

export const FILTER_ACTOR = 'filter';

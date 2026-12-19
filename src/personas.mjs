/**
 * Rotating behavioral personas for PTAL slots.
 *
 * Orthogonal to account/data slots: a behavioral persona changes *how* a
 * tester interacts with the product (web UI, API, or CLI) so consecutive
 * rounds surface distinct classes of bugs.
 */

export const BEHAVIORAL_PERSONAS = [
  {
    id: 'newcomer',
    name: 'Newcomer',
    kinds: ['web', 'api', 'cli'],
    summary: 'Follows docs and hints verbatim without peeking at internals.',
    behaviors: [
      'Follow README/quickstart steps literally and flag every doc-vs-output mismatch.',
      'Copy commands, URLs, and suggested next actions verbatim from errors and help output.',
      'Test cold-start / empty-state paths and unclear defaults.',
    ],
  },
  {
    id: 'impatient',
    name: 'Impatient',
    kinds: ['web', 'api', 'cli'],
    summary: 'Double-submits, cancels mid-flight, retries immediately, and presses Ctrl-C.',
    behaviors: [
      'Fire rapid double-clicks / concurrent duplicate writes (double-click, race) before prior calls settle.',
      'Navigate Back, reload, cancel, or send SIGINT mid-flight and retry immediately.',
      'Verify no stuck spinners, orphaned locks, or duplicate side effects.',
    ],
  },
  {
    id: 'careless',
    name: 'Careless',
    kinds: ['web', 'api', 'cli'],
    summary: 'Typos flags/IDs, pastes stale refs, uses wrong directories and edge inputs.',
    behaviors: [
      'Submit empty, overly long, non-ASCII/emoji, and malformed payloads or arguments.',
      'Pass wrong/stale IDs, invalid flags, wrong working directories, and unexpected MIME types.',
      'Verify helpful error messages, non-zero exit codes, and preserved user input.',
    ],
  },
  {
    id: 'scripter',
    name: 'Scripter',
    kinds: ['web', 'api', 'cli'],
    summary: 'Automates everything with strict JSON, exit codes, headers, and non-TTY pipes.',
    behaviors: [
      'Check machine-readable JSON output, Content-Type headers, pagination cursors, and exit codes.',
      'Run commands without a TTY, pipe stdin/stdout, and chain operations in tight loops.',
      'Verify idempotency keys, deterministic sorting, and stderr vs stdout separation.',
    ],
  },
  {
    id: 'adversary',
    name: 'Adversary',
    kinds: ['web', 'api', 'cli'],
    summary: 'Probes authorization boundaries, cross-user access, and secret/error leakage.',
    behaviors: [
      'Attempt to read, modify, cancel, or approve another slot/user resource with valid own credentials.',
      'Test expired, revoked, missing, and wrong-scheme auth tokens on every surface.',
      'Check logs, responses, and transcripts for leaked tokens, stack traces, or internal paths.',
    ],
  },
  {
    id: 'long-session',
    name: 'Long session',
    kinds: ['web', 'api', 'cli'],
    summary: 'Sustains multi-step state across reloads, token refreshes, and restarts.',
    behaviors: [
      'Carry state across many sequential turns, reloads, and server restarts.',
      'Revisit older records, tasks, or pages after mutations and fault recovery.',
      'Watch for stale caches, memory/file bloat, or broken resume paths.',
    ],
  },
  {
    id: 'keyboard-a11y',
    name: 'Keyboard & Accessibility',
    kinds: ['web'],
    summary: 'Navigates by keyboard, checks focus order, labels, zoom, and compact viewports.',
    behaviors: [
      'Drive dialogs, menus, and forms with Tab, Enter, Space, and Escape.',
      'Verify focus traps, visible focus rings, accessible names, and tap targets >= 44x44px.',
      'Check narrow viewports and dark/light schemes for clipping or contrast failures.',
    ],
  },
];

export function getPersona(id) {
  return BEHAVIORAL_PERSONAS.find((p) => p.id === id) || null;
}

export function eligiblePersonas(kind = 'web') {
  const k = String(kind || 'web').toLowerCase();
  return BEHAVIORAL_PERSONAS.filter((p) => p.kinds.includes(k));
}

/**
 * Assign a behavioral persona to each slot, rotating away from recent rounds
 * recorded in `.ptal/rounds.md` and spreading distinct personas across slots.
 */
export function assignBehavioralPersonas(slots = [], { kind = 'web', recentRounds = [], offset = 0 } = {}) {
  const pool = eligiblePersonas(kind);
  if (!pool.length) return { assignments: {}, summary: '' };

  const lastBySlot = new Map();
  for (const round of recentRounds.slice(-3)) {
    const map = round?.personasMap || {};
    for (const [slotId, personaId] of Object.entries(map)) {
      const hist = lastBySlot.get(slotId) || [];
      hist.push(personaId);
      lastBySlot.set(slotId, hist);
    }
  }

  const usedThisRound = new Set();
  const assignments = {};
  const roundIndex = recentRounds.length + Number(offset || 0);

  slots.forEach((slot, idx) => {
    const slotId = typeof slot === 'string' ? slot : slot?.id;
    if (!slotId) return;

    // Respect explicit persona pinned on the slot config when valid.
    if (slot?.behavioralPersona) {
      const pinned = getPersona(slot.behavioralPersona);
      if (pinned) {
        assignments[slotId] = pinned;
        usedThisRound.add(pinned.id);
        return;
      }
    }

    const recentForSlot = new Set(lastBySlot.get(slotId) || []);
    const start = (roundIndex + idx) % pool.length;
    const rotated = [...pool.slice(start), ...pool.slice(0, start)];

    // Prefer a persona neither used recently on this slot nor already assigned in this round.
    let chosen = rotated.find((p) => !recentForSlot.has(p.id) && !usedThisRound.has(p.id));
    if (!chosen) chosen = rotated.find((p) => !recentForSlot.has(p.id));
    if (!chosen) chosen = rotated.find((p) => !usedThisRound.has(p.id));
    if (!chosen) chosen = rotated[0];

    assignments[slotId] = chosen;
    usedThisRound.add(chosen.id);
  });

  const summary = Object.entries(assignments)
    .map(([slotId, p]) => `${slotId}=${p.id}`)
    .join(', ');

  return { assignments, summary };
}

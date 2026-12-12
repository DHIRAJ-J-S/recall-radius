// What counts as done. Shared by the server, the dashboard and the issue panel.

export const OUTCOMES = {
  confirmed: { label: 'Confirmed affected, needs action', final: false },
  quarantined: { label: 'Out of use, awaiting fix', final: false },
  corrected: { label: 'Corrected per recall notice', final: true },
  removed: { label: 'Returned or disposed of', final: true },
  no_action: { label: 'Affected, no action needed', final: true },
  not_affected: { label: 'Checked: not affected', final: true },
};

/** Most devices one request may record. The screens send longer lists in batches. */
export const MAX_PER_REQUEST = 200;

/** A device cleared while the text was unclear is reopened if the FDA later names it outright. */
export function isResolved(verdict, outcome) {
  if (!outcome || !OUTCOMES[outcome.outcome]?.final) return false;
  return !(verdict === 'affected' && outcome.outcome === 'not_affected' && outcome.verdict !== 'affected');
}

/** `required` maps a device hash to its verdict, for every device that needs an outcome. */
export function summarize(required, state, outcomes) {
  const hashes = Object.keys(required);
  const resolved = hashes.filter((h) => isResolved(required[h], outcomes[h])).length;
  const outstanding = hashes.length - resolved;
  // Devices the FDA names outright that still need something done.
  const urgent = hashes.filter((h) => required[h] === 'affected' && !isResolved(required[h], outcomes[h])).length;
  const status = state.closed && outstanding === 0 ? 'closed' : state.issue ? 'in_progress' : 'new';
  return { total: hashes.length, resolved, outstanding, urgent, status };
}

/** Counts each device once, however many recalls it appears in. */
export function countDevices(loaded) {
  const affected = new Set();
  const review = new Set();
  for (const { found, outcomes } of loaded) {
    for (const [hash, verdict] of Object.entries(found.required)) {
      if (!isResolved(verdict, outcomes[hash])) (verdict === 'affected' ? affected : review).add(hash);
    }
  }
  return { affected: affected.size, reviewOnly: [...review].filter((hash) => !affected.has(hash)).length };
}

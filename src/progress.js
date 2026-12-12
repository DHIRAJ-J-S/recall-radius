// What counts as done. Shared by the server, the dashboard and the issue panel.

export const OUTCOMES = {
  quarantined: { label: 'Out of use, awaiting fix', final: false },
  corrected: { label: 'Corrected per recall notice', final: true },
  removed: { label: 'Returned or disposed of', final: true },
  not_affected: { label: 'Checked: not affected', final: true },
};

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
  const status = state.closed && outstanding === 0 ? 'closed' : state.issue ? 'in_progress' : 'new';
  return { total: hashes.length, resolved, outstanding, status };
}

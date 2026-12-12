// The steps people take on a recall case: view, record outcomes, open an issue, close.
import * as jira from './jira.js';
import { OUTCOMES, isResolved, summarize } from './progress.js';
import * as store from './store.js';

const { UserError } = jira;
const VERDICTS = { affected: 'Affected', review: 'Needs review' };
const MAX_NOTE = 1000;
const ROWS_PER_COMMENT = 60;

const fdaLink = (id) => `https://www.accessdata.fda.gov/scripts/cdrh/cfdocs/cfRES/res.cfm?id=${id}`;

const overview = ({ found, state, outcomes }) => {
  const { event, firm, title, reason, posted, classification, counts, required } = found;
  const progress = summarize(required, state, outcomes);
  return { event, firm, title, reason, posted, classification, counts, issue: state.issue ?? null, closed: state.closed ?? null, progress };
};

const CLASS_ORDER = { 'Class I': 0, 'Class II': 1, 'Class III': 2 };
const STATUS_ORDER = { new: 0, in_progress: 1, closed: 2 };

export async function listCases(projectId) {
  return (await store.loadCases(projectId)).map(overview).sort(
    (a, b) =>
      STATUS_ORDER[a.progress.status] - STATUS_ORDER[b.progress.status] ||
      (CLASS_ORDER[a.classification] ?? 3) - (CLASS_ORDER[b.classification] ?? 3) ||
      b.counts.affected - a.counts.affected ||
      b.posted.localeCompare(a.posted)
  );
}

async function load(projectId, event) {
  const found = await store.getCase(projectId, event);
  if (!found) throw new UserError(`Recall ${event} is not in this project. It may have been cleared by a newer check.`);
  const [state, outcomes] = await Promise.all([store.getState(projectId, event), store.getOutcomes(projectId, event)]);
  return { found, state, outcomes };
}

export async function getCase(projectId, event) {
  const loaded = await load(projectId, event);
  const units = (await store.getUnits(projectId, loaded.found)).map((unit) => {
    const outcome = loaded.outcomes[store.hashTag(unit.assetTag)] ?? null;
    return { ...unit, outcome, resolved: unit.verdict === 'not_listed' || isResolved(unit.verdict, outcome) };
  });
  const { recalls, action } = loaded.found;
  return { ...overview(loaded), action, recalls: recalls.map((r) => ({ ...r, url: fdaLink(r.id) })), units };
}

export async function recordOutcome(projectId, event, { assetTags, outcome, note }, user) {
  const choice = Object.hasOwn(OUTCOMES, outcome) ? OUTCOMES[outcome] : null;
  if (!choice) throw new UserError('Choose an outcome from the list.');
  const evidence = String(note ?? '').trim();
  if (choice.final && !evidence) throw new UserError('Add a note saying how this was confirmed, such as a work order number.');
  if (evidence.length > MAX_NOTE) throw new UserError(`Keep the note under ${MAX_NOTE} characters.`);
  if (!Array.isArray(assetTags) || !assetTags.length) throw new UserError('Choose at least one device.');

  const { found } = await load(projectId, event);
  const verdictOf = (tag) => found.required[store.hashTag(String(tag))];
  for (const tag of assetTags) {
    if (!verdictOf(tag)) throw new UserError(`Device ${tag} does not need an outcome for this recall.`);
  }
  const at = new Date().toISOString();
  for (let i = 0; i < assetTags.length; i += 20) {
    await Promise.all(
      assetTags.slice(i, i + 20).map((tag) =>
        store.saveOutcome(projectId, event, String(tag), {
          outcome, note: evidence, verdict: verdictOf(tag), by: user.name, accountId: user.accountId, at,
        })
      )
    );
  }
}

function describe(found, units) {
  const shown = units.filter((u) => u.verdict !== 'not_listed');
  const content = [
    jira.paragraph(found.reason),
    jira.heading('What the FDA record says to do'),
    jira.paragraph(found.action || 'The FDA record gives no instructions. Contact the manufacturer.'),
    jira.heading('Devices to deal with'),
    jira.table(
      ['Asset tag', 'Device', 'Serial or lot', 'Location', 'Match'],
      shown.slice(0, 50).map((u) => [u.assetTag, u.name || u.model, u.serial || u.lot, u.location, VERDICTS[u.verdict]])
    ),
  ];
  if (shown.length > 50) content.push(jira.paragraph(`${shown.length - 50} more devices are listed in RecallRadius.`));
  content.push(
    jira.heading('FDA records'),
    ...found.recalls.slice(0, 10).map((r) => jira.linkTo(r.number, fdaLink(r.id))),
    jira.paragraph('Matched automatically against public FDA data. Confirm against the manufacturer’s notice before acting.')
  );
  return jira.doc(...content);
}

export async function openIssue(as, projectId, event) {
  const { found, state } = await load(projectId, event);
  if (state.issue) return state.issue;
  if (!(await store.reserveIssue(projectId, event))) throw new UserError('Someone else is opening this issue right now. Refresh in a moment.');
  try {
    const current = await store.getState(projectId, event);
    if (current.issue) return current.issue;
    const units = await store.getUnits(projectId, found);
    const summary = `${found.classification ? `[${found.classification}] ` : ''}Recall ${event}: ${found.title}`.slice(0, 250);
    const issue = await jira.createIssue(as, projectId, summary, describe(found, units));
    await store.saveState(projectId, event, { ...current, issue });
    await store.linkIssue(issue.id, projectId, event);
    return issue;
  } finally {
    await store.releaseIssue(projectId, event);
  }
}

/** Closes a case once every device has a final outcome, and writes the record to its issue. */
export async function closeCase(as, projectId, event, user) {
  const { found, state, outcomes } = await load(projectId, event);
  const progress = summarize(found.required, state, outcomes);
  if (progress.outstanding) throw new UserError(`${progress.outstanding} of ${progress.total} devices still need a final outcome.`);
  if (progress.status === 'closed') return { issueDone: true };

  let issueDone = true;
  if (state.issue) {
    const units = (await store.getUnits(projectId, found)).filter((u) => u.verdict !== 'not_listed');
    const rows = units.map((u) => {
      const o = outcomes[store.hashTag(u.assetTag)];
      return [u.assetTag, u.serial || u.lot, OUTCOMES[o.outcome].label, o.note.slice(0, 200), `${o.by}, ${o.at.slice(0, 10)}`];
    });
    for (let i = 0; i < rows.length; i += ROWS_PER_COMMENT) {
      const title = i ? 'Closure record, continued' : `Closure record: all ${rows.length} devices accounted for`;
      const header = ['Asset tag', 'Serial or lot', 'Outcome', 'Evidence', 'Recorded by'];
      await jira.addComment(as, state.issue.id, jira.doc(jira.heading(title), jira.table(header, rows.slice(i, i + ROWS_PER_COMMENT))));
    }
    issueDone = await jira.finishIssue(as, state.issue.id);
  }
  await store.saveState(projectId, event, { ...state, closed: { by: user.name, at: new Date().toISOString() } });
  return { issueDone };
}

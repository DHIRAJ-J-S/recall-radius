// The steps people take on a recall case: view, record outcomes, open an issue, close.
import * as jira from './jira.js';
import { MAX_PER_REQUEST, OUTCOMES, countDevices, isResolved, summarize } from './progress.js';
import * as store from './store.js';

const { UserError } = jira;
const VERDICTS = { affected: 'Affected', review: 'Needs review' };
const MAX_NOTE = 1000;
const ROWS_PER_COMMENT = 60;

const fdaLink = (id) => `https://www.accessdata.fda.gov/scripts/cdrh/cfdocs/cfRES/res.cfm?id=${id}`;

const overview = ({ found, state, outcomes }, nameOf) => {
  const { event, firm, title, reason, posted, classification, counts, required, ended = false, isNew = false } = found;
  const progress = summarize(required, state, outcomes);
  return { event, firm, title, reason, posted, classification, counts, ended, isNew, issue: state.issue ?? null, closed: state.closed ? { ...state.closed, by: nameOf(state.closed.by) } : null, progress };
};

const CLASS_ORDER = { 'Class I': 0, 'Class II': 1, 'Class III': 2 };
const STATUS_ORDER = { new: 0, in_progress: 0, closed: 1 };

/** Every case, most urgent first, with the number of separate devices behind them. */
export async function listCases(projectId) {
  const [loaded, nameOf] = await Promise.all([store.loadCases(projectId), store.getNames(projectId)]);
  const cases = loaded.map((one) => overview(one, nameOf)).sort(
    (a, b) =>
      STATUS_ORDER[a.progress.status] - STATUS_ORDER[b.progress.status] ||
      Number(b.progress.urgent > 0) - Number(a.progress.urgent > 0) ||
      (CLASS_ORDER[a.classification] ?? 3) - (CLASS_ORDER[b.classification] ?? 3) ||
      b.progress.urgent - a.progress.urgent ||
      b.posted.localeCompare(a.posted)
  );
  return { cases, devices: countDevices(loaded) };
}

async function load(projectId, event) {
  const found = await store.getCase(projectId, event);
  if (!found) throw new UserError(`Recall ${event} is not in this project. It may have been cleared by a newer check.`);
  const [state, outcomes] = await Promise.all([store.getState(projectId, event), store.getOutcomes(projectId, event)]);
  return { found, state, outcomes };
}

export async function getCase(projectId, event) {
  const [loaded, nameOf] = await Promise.all([load(projectId, event), store.getNames(projectId)]);
  const units = (await store.getUnits(projectId, loaded.found)).map((unit) => {
    const saved = loaded.outcomes[store.hashTag(unit.assetTag)];
    const outcome = saved ? { ...saved, by: nameOf(saved.by) } : null;
    return { ...unit, outcome, resolved: unit.verdict === 'not_listed' || isResolved(unit.verdict, outcome) };
  });
  const { recalls, action } = loaded.found;
  const history = (await store.getLog(projectId, event)).map((entry) => ({ ...entry, by: nameOf(entry.by) }));
  return { ...overview(loaded, nameOf), action, recalls: recalls.map((r) => ({ ...r, url: fdaLink(r.id) })), units, history };
}

function checkChange({ assetTags, outcome, note }) {
  const choice = Object.hasOwn(OUTCOMES, outcome) ? OUTCOMES[outcome] : null;
  if (!choice) throw new UserError('Choose an outcome from the list.');
  const evidence = String(note ?? '').trim();
  if (choice.final && !evidence) throw new UserError('Add a note saying how this was confirmed, such as a work order number.');
  if (evidence.length > MAX_NOTE) throw new UserError(`Keep the note under ${MAX_NOTE} characters.`);
  if (!Array.isArray(assetTags) || !assetTags.length) throw new UserError('Choose at least one device.');
  if (assetTags.length > MAX_PER_REQUEST) throw new UserError(`Record at most ${MAX_PER_REQUEST} devices at a time.`);
  return { tags: assetTags.map(String), evidence };
}

/** Checks a change without saving it. */
export async function planOutcome(projectId, event, change) {
  const { tags, evidence } = checkChange(change);
  const { found, state, outcomes } = await load(projectId, event);
  if (summarize(found.required, state, outcomes).status === 'closed') {
    throw new UserError(`Recall ${event} is closed. Reopen it before changing an outcome.`);
  }
  const unknown = tags.find((tag) => !found.required[store.hashTag(tag)]);
  if (unknown) throw new UserError(`Device ${unknown} does not need an outcome for this recall.`);
  return { tags, evidence, outcomes, required: found.required };
}

export async function recordOutcome(projectId, event, change, user) {
  const { tags, evidence, outcomes, required } = await planOutcome(projectId, event, change);
  const by = await store.rememberPerson(projectId, user);
  const at = new Date().toISOString();
  // The history entry goes first, so no outcome can change without leaving a trace.
  await store.addLog(projectId, event, {
    type: 'outcome', outcome: change.outcome, note: evidence, by,
    devices: tags.map((tag) => ({ assetTag: tag, before: outcomes[store.hashTag(tag)]?.outcome ?? null })),
  });
  for (let i = 0; i < tags.length; i += 20) {
    await Promise.all(
      tags.slice(i, i + 20).map((tag) =>
        store.saveOutcome(projectId, event, tag, {
          outcome: change.outcome, note: evidence, verdict: required[store.hashTag(tag)], by, at,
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

const inDays = (days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

export async function openIssue(as, projectId, event) {
  const { found, state } = await load(projectId, event);
  if (state.issue) return state.issue;
  if (!(await store.reserveIssue(projectId, event))) throw new UserError('Someone else is opening this work item right now. Refresh in a moment.');
  try {
    const current = await store.getState(projectId, event);
    if (current.issue) return current.issue;
    const [units, settings] = await Promise.all([store.getUnits(projectId, found), store.getSettings(projectId)]);
    const summary = `${found.classification ? `[${found.classification}] ` : ''}Recall ${event}: ${found.title}`.slice(0, 250);
    const issue = await jira.createIssue(as, projectId, summary, describe(found, units), {
      urgent: found.classification === 'Class I',
      owner: settings.owner?.accountId,
      dueDate: inDays(settings.dueDays),
      labels: ['device-recall', ...(found.classification ? [`fda-${found.classification.toLowerCase().replace(' ', '-')}`] : [])],
    });
    await store.saveState(projectId, event, { ...current, issue });
    await store.linkIssue(issue.id, projectId, event);
    return issue;
  } finally {
    await store.releaseIssue(projectId, event);
  }
}

async function writeClosureRecord(as, issue, units, outcomes, nameOf) {
  const rows = units.map((u) => {
    const o = outcomes[store.hashTag(u.assetTag)];
    return [u.assetTag, u.serial || u.lot, OUTCOMES[o.outcome].label, o.note.slice(0, 200), `${nameOf(o.by)}, ${o.at.slice(0, 16).replace('T', ' ')} UTC`];
  });
  for (let i = 0; i < rows.length; i += ROWS_PER_COMMENT) {
    const title = i ? 'Closure record, continued' : `Closure record: all ${rows.length} devices accounted for`;
    const header = ['Asset tag', 'Serial or lot', 'Outcome', 'Evidence', 'Recorded by'];
    await jira.addComment(as, issue.id, jira.doc(jira.heading(title), jira.table(header, rows.slice(i, i + ROWS_PER_COMMENT))));
  }
}

/** Closes a case once every device has a final outcome, and writes the record to its work item. */
export async function closeCase(as, projectId, event, user) {
  const { found, state, outcomes } = await load(projectId, event);
  const progress = summarize(found.required, state, outcomes);
  if (progress.outstanding) throw new UserError(`${progress.outstanding} of ${progress.total} devices still need a final outcome.`);
  if (progress.status === 'closed') return { issueDone: true };

  // The closure record has to live in Jira, so a case closed without a work item gets one now.
  const issue = state.issue ?? (await openIssue(as, projectId, event));
  const units = (await store.getUnits(projectId, found)).filter((u) => u.verdict !== 'not_listed');
  await writeClosureRecord(as, issue, units, outcomes, await store.getNames(projectId));
  const issueDone = await jira.moveIssue(as, issue.id, true);
  const by = await store.rememberPerson(projectId, user);
  await store.addLog(projectId, event, { type: 'closed', by });
  await store.saveState(projectId, event, { issue, closed: { by, at: new Date().toISOString() } });
  return { issueDone };
}

/** Reopens a closed case and takes its work item out of done. Without a user, the app itself is reopening it. */
export async function reopenCase(as, projectId, event, { user, reason }) {
  const why = String(reason ?? '').trim().slice(0, MAX_NOTE);
  if (!why) throw new UserError('Say why this recall is being reopened.');
  const { state } = await load(projectId, event);
  if (!state.closed) throw new UserError(`Recall ${event} is not closed.`);
  const by = user ? await store.rememberPerson(projectId, user) : store.APP;
  await store.addLog(projectId, event, { type: 'reopened', by, note: why });
  await store.saveState(projectId, event, { issue: state.issue });
  if (!state.issue) return { issueMoved: true };
  await jira.addComment(as, state.issue.id, jira.doc(jira.paragraph(`Reopened by ${user?.name ?? 'RecallRadius'}. ${why}`)));
  return { issueMoved: await jira.moveIssue(as, state.issue.id, false) };
}

/** Tells people that a check found devices needing a fresh look, and reopens the case if it was closed. */
export async function reportGrowth(as, projectId, { event, added }) {
  const reason = `The latest FDA check found ${added} ${added === 1 ? 'device that needs' : 'devices that need'} a decision for recall ${event}.`;
  const { state } = await load(projectId, event);
  if (state.closed) return reopenCase(as, projectId, event, { reason });
  if (state.issue) await jira.addComment(as, state.issue.id, jira.doc(jira.paragraph(`${reason} Open RecallRadius to record what was done.`)));
}

// Entry points: screens, background jobs and agent actions.
import { createHash } from 'node:crypto';
import api, { privacy } from '@forge/api';
import { Queue } from '@forge/events';
import Resolver from '@forge/resolver';
import * as cases from './cases.js';
import { MAX_DEVICES } from './csv.js';
import { classesForEvents, recallsForDevice } from './fda.js';
import * as jira from './jira.js';
import { VERDICT_RANK, matchDevice, prepareRecall } from './matcher.js';
import { OUTCOMES } from './progress.js';
import { scanProject } from './scan.js';
import * as store from './store.js';

const { UserError } = jira;
const scanQueue = new Queue({ key: 'scan' });
const STALLED_AFTER = 20 * 60 * 1000;
const FIELDS = ['assetTag', 'name', 'manufacturer', 'model', 'catalog', 'serial', 'lot', 'udi', 'location'];
const NEEDS = {
  view: ['BROWSE_PROJECTS', 'You do not have access to this project.'],
  work: ['EDIT_ISSUES', 'You need permission to edit work items in this project to do that.'],
  create: ['CREATE_ISSUES', 'You need permission to create work items in this project to do that.'],
  admin: ['ADMINISTER_PROJECTS', 'Only project administrators can do that.'],
};

async function requireAccess(projectId, level) {
  const [permission, message] = NEEDS[level];
  if (!projectId || !(await jira.can(projectId, permission))) throw new UserError(message);
}

/** Turns expected problems into a message, and hides the details of unexpected ones. */
async function answer(work) {
  try {
    return { ok: true, data: (await work()) ?? null };
  } catch (error) {
    if (error instanceof UserError) return { ok: false, error: error.message };
    console.error(error);
    return { ok: false, error: 'Something went wrong. Try again in a minute.' };
  }
}

const isBusy = (sync) => ['queued', 'running'].includes(sync.status) && Date.now() - Date.parse(sync.startedAt) < STALLED_AFTER;

async function startScan(projectId) {
  if (isBusy(await store.getSync(projectId))) throw new UserError('A recall check is already running.');
  await store.saveSync(projectId, { status: 'queued', startedAt: new Date().toISOString() });
  try {
    await scanQueue.push({ body: { projectId } });
  } catch (error) {
    await store.saveSync(projectId, { status: 'failed', finishedAt: new Date().toISOString(), error: 'The check could not be started.' });
    throw error;
  }
}

const cleanRow = (row) => Object.fromEntries(FIELDS.map((f) => [f, String(row?.[f] ?? '').trim().slice(0, 200)]));

/** Compares one device with live FDA data, without needing it in the inventory. */
async function checkOne(input) {
  const device = cleanRow(input);
  if (!device.manufacturer) throw new UserError('Enter the manufacturer.');
  if (!device.model && !device.catalog && !device.udi) throw new UserError('Enter a model number, catalog number or UDI.');
  const { results, total } = await recallsForDevice(device);
  const matches = results
    .map((recall) => {
      const match = matchDevice(prepareRecall(recall), device);
      return (
        match && {
          ...match,
          recall: recall.product_res_number,
          event: recall.res_event_number,
          firm: recall.recalling_firm,
          reason: String(recall.reason_for_recall ?? '').slice(0, 600),
          posted: recall.event_date_posted,
        }
      );
    })
    .filter(Boolean)
    .sort((a, b) => VERDICT_RANK[b.verdict] - VERDICT_RANK[a.verdict])
    .slice(0, 25);
  // The class helps people judge urgency, but an answer without it is better than none.
  const classes = await classesForEvents([...new Set(matches.map((m) => m.event))]).catch((error) => {
    console.warn(`Device check without recall classes: ${error.message}`);
    return {};
  });
  for (const match of matches) match.classification = classes[match.event] ?? null;
  return { matches, searched: results.length, incomplete: total > results.length };
}

// --- Screens

const resolver = new Resolver();

const define = (name, level, work) =>
  resolver.define(name, ({ payload, context }) =>
    answer(async () => {
      const projectId = String(context.extension.project?.id ?? '');
      await requireAccess(projectId, level);
      return work(projectId, payload ?? {}, context);
    })
  );

define('dashboard', 'view', async (projectId) => {
  const [inventory, sync, settings, list, canWork, canAdmin] = await Promise.all([
    store.getInventoryInfo(projectId),
    store.getSync(projectId),
    store.getSettings(projectId),
    cases.listCases(projectId),
    jira.can(projectId, NEEDS.work[0]),
    jira.can(projectId, NEEDS.admin[0]),
  ]);
  return { inventory: inventory ?? null, sync: { ...sync, busy: isBusy(sync) }, settings, ...list, canWork, canAdmin };
});
define('case', 'view', (projectId, { event }) => cases.getCase(projectId, String(event)));
define('inventory', 'view', (projectId) => store.getInventory(projectId));
define('check', 'view', (_, { device }) => checkOne(device));

define('record', 'work', async (projectId, { event, ...change }) => {
  await cases.recordOutcome(projectId, String(event), change, await jira.currentUser());
});
define('openIssue', 'create', (projectId, { event }) => cases.openIssue(api.asUser(), projectId, String(event)));
define('close', 'work', async (projectId, { event }) =>
  cases.closeCase(api.asUser(), projectId, String(event), await jira.currentUser())
);

define('reopen', 'work', async (projectId, { event, reason }) =>
  cases.reopenCase(api.asUser(), projectId, String(event), { user: await jira.currentUser(), reason })
);

define('importPart', 'admin', async (projectId, { version, part, rows }) => {
  const wellFormed =
    Number.isSafeInteger(version) && Number.isInteger(part) && part >= 0 && part < MAX_DEVICES &&
    Array.isArray(rows) && rows.length > 0 && rows.length <= 300;
  if (!wellFormed) throw new UserError('The import was malformed.');
  const devices = rows.map(cleanRow);
  if (devices.some((d) => !d.assetTag)) throw new UserError('Every device needs an asset tag.');
  if (part === 0) await store.dropAbandonedUploads(projectId, version);
  await store.saveInventoryPart(projectId, version, part, devices);
});
define('importFinish', 'admin', async (projectId, { version, parts, count, sample }, context) => {
  const wellFormed = Number.isSafeInteger(version) && Number.isInteger(parts) && parts > 0 && Number.isInteger(count) && count > 0;
  if (!wellFormed || count > MAX_DEVICES || parts > count) throw new UserError('The import was malformed.');
  // A running check is still reading the current list, so it must not be replaced yet.
  if (isBusy(await store.getSync(projectId))) throw new UserError('Wait for the recall check to finish, then import again.');
  const project = { id: projectId, key: context.extension.project.key };
  await store.activateInventory(project, { version, parts, count, sample: sample === true });
  await startScan(projectId);
});
define('scan', 'work', async (projectId) => {
  if (!(await store.getInventoryInfo(projectId))) throw new UserError('Import your equipment first.');
  await startScan(projectId);
});
define('saveSettings', 'admin', (projectId, { autoIssues, owner, dueDays }) => {
  if (!['off', 'class1', 'all'].includes(autoIssues)) throw new UserError('Choose when to open work items.');
  if (!Number.isInteger(dueDays) || dueDays < 1 || dueDays > 365) throw new UserError('Choose between 1 and 365 days.');
  return store.saveSettings(projectId, { autoIssues, dueDays, ownerId: owner ? String(owner).slice(0, 128) : null });
});
define('deleteData', 'admin', async (projectId) => {
  if (isBusy(await store.getSync(projectId))) throw new UserError('Wait for the recall check to finish first.');
  await store.deleteProjectData(projectId);
});

// The panel shown on a Jira issue.
define('issueCase', 'view', async (projectId, _, context) => {
  const link = await store.findByIssue(String(context.extension.issue.id));
  if (!link || link.projectId !== projectId) return null;
  return { ...(await cases.getCase(projectId, link.event)), canWork: await jira.can(projectId, NEEDS.work[0]) };
});

export const screens = resolver.getDefinitions();

// --- Background jobs

export async function dailyCheck() {
  for (const { id } of await store.getProjects()) {
    try {
      if (!isBusy(await store.getSync(id))) await startScan(id);
    } catch (error) {
      console.error(`Could not start the daily check for project ${id}`, error);
    }
  }
}

/** Tells Atlassian whose details are stored, then erases closed accounts and refreshes changed ones. */
export async function reportPeople() {
  const people = await store.getAllPeople();
  const oldest = new Map();
  for (const { value: { accountId, updatedAt } } of people) {
    if (!oldest.has(accountId) || updatedAt < oldest.get(accountId)) oldest.set(accountId, updatedAt);
  }
  if (!oldest.size) return;
  const changes = await privacy.reportPersonalData([...oldest].map(([accountId, updatedAt]) => ({ accountId, updatedAt })));
  const statusOf = new Map((changes ?? []).map(({ accountId, status }) => [accountId, status]));
  for (const { key, value } of people) {
    const status = statusOf.get(value.accountId);
    try {
      const name = status === 'updated' ? await jira.getUserName(api.asApp(), value.accountId) : null;
      if (name) await store.savePerson(key, { ...value, name: value.name && name, updatedAt: new Date().toISOString() });
      else if (status) await store.forgetPerson(key);
    } catch (error) {
      console.error('Could not refresh a person. The next report tries again.', error);
    }
  }
}

export async function runScan({ body: { projectId } }) {
  const app = api.asApp();
  // Runs before the check counts as finished, so the screen shows the new work items when it reloads.
  const followUp = async (grown) => {
    for (const change of grown) {
      await cases.reportGrowth(app, projectId, change).catch((error) => console.error(`Could not report new devices for recall ${change.event}`, error));
    }
    await openUrgentIssues(app, projectId).catch((error) => console.error('Could not open work items', error));
  };
  try {
    await scanProject(projectId, followUp);
  } catch {
    // Already logged and shown on the dashboard. The next daily check tries again.
  }
}

/** Opens work items without being asked, for the recalls the project chose in its settings. */
async function openUrgentIssues(app, projectId) {
  const [{ autoIssues, chosen }, inventory] = await Promise.all([store.getSettings(projectId), store.getInventoryInfo(projectId)]);
  if (autoIssues === 'off') return;
  // Someone trying the sample should not find work items they did not ask for.
  if (inventory.sample && !chosen) return;
  for (const { event, classification, counts, issue, progress } of (await cases.listCases(projectId)).cases) {
    if (issue || !counts.affected || !progress.outstanding || (autoIssues === 'class1' && classification !== 'Class I')) continue;
    await cases.openIssue(app, projectId, event).catch((error) => console.error(`Could not open a work item for recall ${event}`, error));
  }
}

// --- Agent and MCP actions

async function projectFor(payload, level) {
  const named = String(payload.projectKey ?? '').trim();
  const key = named || payload.context?.jira?.projectKey;
  if (key) {
    const { id } = await jira.getProjectByKey(key);
    await requireAccess(id, named ? level : 'view');
    if (await store.getProject(id)) {
      await requireAccess(id, level);
      return id;
    }
    if (named) throw new UserError(`RecallRadius has no equipment list for project ${named}.`);
    // The chat was opened from a project that does not use the app, so look for one that does.
  }
  const visible = [];
  for (const project of await store.getProjects()) {
    if (await jira.can(project.id, NEEDS.view[0])) visible.push(project);
  }
  if (!visible.length) throw new UserError('No project you can see has an equipment list in RecallRadius yet.');
  if (visible.length > 1) throw new UserError(`Say which project to use: ${visible.map((p) => p.key).join(', ')}.`);
  await requireAccess(visible[0].id, level);
  return visible[0].id;
}

const CAUTION =
  'This supports staff checks and does not replace them. No match is not proof that a device is safe. Confirm against the manufacturer’s notice.';

export const checkDeviceAction = (payload) => answer(async () => ({ ...(await checkOne(payload)), caution: CAUTION }));

export const listRecallsAction = (payload) =>
  answer(async () => {
    const projectId = await projectFor(payload, 'view');
    const { cases: all, devices } = await cases.listCases(projectId);
    const list = all.filter((c) => payload.includeClosed === true || c.progress.status !== 'closed');
    return { recalls: list.slice(0, 50), total: list.length, devices, lastCheck: await store.getSync(projectId), caution: CAUTION };
  });

/** Said in words, because an agent can miss a count and call an unfinished recall ready to close. */
const whatIsLeft = ({ status, outstanding, total }) => {
  if (status === 'closed') return 'This recall is closed.';
  if (outstanding) return `${outstanding} of ${total} devices still need a final outcome, so this recall cannot be closed yet.`;
  return 'Every device has a final outcome. This recall can be closed on the RecallRadius page in Jira.';
};

export const getRecallAction = (payload) =>
  answer(async () => {
    const found = await cases.getCase(await projectFor(payload, 'view'), String(payload.recallEvent).trim());
    const units = found.units.filter((u) => u.verdict !== 'not_listed');
    return { left: whatIsLeft(found.progress), ...found, units: units.slice(0, 100), devicesNotShown: Math.max(0, units.length - 100), caution: CAUTION };
  });

/** Identifies one exact change by one person, so a confirmation cannot be reused for another. */
const confirmationFor = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 8);

/** The first call changes nothing and returns what would be saved. Saving needs the code it returned. */
export const recordOutcomeAction = (payload) =>
  answer(async () => {
    const projectId = await projectFor(payload, 'work');
    const event = String(payload.recallEvent).trim();
    const assetTag = String(payload.assetTag).trim();
    const change = { assetTags: [assetTag], outcome: payload.outcome, note: payload.note };
    const user = await jira.currentUser();
    const { evidence, outcomes } = await cases.planOutcome(projectId, event, change);
    const before = outcomes[store.hashTag(assetTag)];
    const code = confirmationFor(projectId, event, assetTag, change.outcome, evidence, before?.at ?? '', user.accountId);
    if (String(payload.confirmation ?? '').trim() !== code) {
      const device = (await cases.getCase(projectId, event)).units.find((u) => u.assetTag === assetTag);
      return {
        saved: false,
        confirmation: code,
        wouldRecord: {
          assetTag, device: device.name || device.model, serial: device.serial, location: device.location, recall: event,
          outcome: OUTCOMES[change.outcome].label, note: evidence, replaces: before ? OUTCOMES[before.outcome].label : null,
        },
        next: 'Nothing has been saved. Show this to the person. If they agree, call again with the same values and this confirmation.',
      };
    }
    await cases.recordOutcome(projectId, event, change, user);
    const { progress } = await cases.getCase(projectId, event);
    return { saved: true, assetTag, recorded: OUTCOMES[change.outcome].label, final: OUTCOMES[change.outcome].final, left: whatIsLeft(progress) };
  });

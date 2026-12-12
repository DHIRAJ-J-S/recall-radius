// Entry points: screens, background jobs and agent actions.
import api from '@forge/api';
import { Queue } from '@forge/events';
import Resolver from '@forge/resolver';
import * as cases from './cases.js';
import { MAX_DEVICES } from './csv.js';
import { recallsForDevice } from './fda.js';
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
  return { inventory: inventory ?? null, sync: { ...sync, busy: isBusy(sync) }, settings, cases: list, canWork, canAdmin };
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

define('importPart', 'admin', async (projectId, { version, part, rows }) => {
  const wellFormed =
    Number.isSafeInteger(version) && Number.isInteger(part) && part >= 0 && part < MAX_DEVICES &&
    Array.isArray(rows) && rows.length > 0 && rows.length <= 300;
  if (!wellFormed) throw new UserError('The import was malformed.');
  const devices = rows.map(cleanRow);
  if (devices.some((d) => !d.assetTag)) throw new UserError('Every device needs an asset tag.');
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
define('saveSettings', 'admin', (projectId, { autoIssues }) => store.saveSettings(projectId, { autoIssues: autoIssues === true }));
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

export async function runScan({ body: { projectId } }) {
  let grown;
  try {
    ({ grown } = await scanProject(projectId));
  } catch {
    return; // already logged and shown on the dashboard; the next daily check tries again
  }
  const app = api.asApp();
  for (const { event, added, issue } of grown) {
    const devices = added === 1 ? 'device' : 'devices';
    const message = `The latest FDA check matched ${added} more ${devices} to recall ${event}. Open RecallRadius to record what was done.`;
    await jira
      .addComment(app, issue.id, jira.doc(jira.paragraph(message)))
      .catch((error) => console.error(`Could not comment on ${issue.key}`, error));
  }
  if (!(await store.getSettings(projectId)).autoIssues) return;
  for (const { event, counts, issue, closed } of await cases.listCases(projectId)) {
    if (issue || closed || !counts.affected) continue;
    await cases.openIssue(app, projectId, event).catch((error) => console.error(`Could not open an issue for recall ${event}`, error));
  }
}

// --- Agent and MCP actions

async function projectFor(payload, level) {
  const key = String(payload.projectKey || payload.context?.jira?.projectKey || '').trim();
  if (key) {
    const { id } = await jira.getProjectByKey(key);
    await requireAccess(id, level);
    if (!(await store.getProject(id))) throw new UserError(`RecallRadius has no equipment list for project ${key}.`);
    return id;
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
    const list = (await cases.listCases(projectId)).filter((c) => payload.includeClosed === true || c.progress.status !== 'closed');
    return { recalls: list.slice(0, 50), total: list.length, lastCheck: await store.getSync(projectId), caution: CAUTION };
  });

export const getRecallAction = (payload) =>
  answer(async () => {
    const found = await cases.getCase(await projectFor(payload, 'view'), String(payload.recallEvent).trim());
    const units = found.units.filter((u) => u.verdict !== 'not_listed');
    return { ...found, units: units.slice(0, 100), devicesNotShown: Math.max(0, units.length - 100), caution: CAUTION };
  });

export const recordOutcomeAction = (payload) =>
  answer(async () => {
    const projectId = await projectFor(payload, 'work');
    const event = String(payload.recallEvent).trim();
    const assetTag = String(payload.assetTag).trim();
    const change = { assetTags: [assetTag], outcome: payload.outcome, note: payload.note };
    await cases.recordOutcome(projectId, event, change, await jira.currentUser());
    return { assetTag, recorded: OUTCOMES[payload.outcome].label };
  });

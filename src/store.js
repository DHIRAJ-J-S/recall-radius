// Everything the app keeps, in Forge key-value storage. Keys are scoped by Jira project ID.
//
//   project:<p>           { id, key, name }            projects that use the app
//   settings:<p>          { autoIssues, owner, dueDays, chosen }
//   inventory:<p>         { version, parts, count, sample, importedAt }
//   devices:<p>:<v>:<n>   device rows, split to stay under the value size limit
//   sync:<p>              progress and result of the last recall check
//   case:<p>:<e>          one recall event that touches this project's devices
//   units:<p>:<e>:<n>     the matched devices of that event
//   state:<p>:<e>         { issue, closed }            written by people, never by a scan
//   outcome:<p>:<e>:<h>   what was done about one device
//   log:<p>:<e>:<t>:<r>   one history entry, never changed once written
//   issue:<i>             { projectId, event }         finds the case from a Jira issue
//   person:<p>:<k>        { accountId, name, updatedAt }
//
// Names and account IDs live only in person records. Everything else refers to a person by key,
// so deleting one record removes that person from the whole app.
import { createHash, randomUUID } from 'node:crypto';
import { kvs, WhereConditions } from '@forge/kvs';
import { UserError } from './jira.js';

const ROWS_PER_PART = 300;

export const hashTag = (assetTag) => createHash('sha256').update(assetTag).digest('hex').slice(0, 16);

export async function listByPrefix(prefix) {
  const found = [];
  let cursor;
  do {
    let query = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(100);
    if (cursor) query = query.cursor(cursor);
    const page = await query.getMany();
    found.push(...page.results);
    cursor = page.nextCursor;
  } while (cursor);
  return found;
}

async function deleteKeys(keys) {
  for (let i = 0; i < keys.length; i += 20) await Promise.all(keys.slice(i, i + 20).map((key) => kvs.delete(key)));
}

const deleteByPrefix = async (prefix) => deleteKeys((await listByPrefix(prefix)).map(({ key }) => key));

export const getProjects = async () => (await listByPrefix('project:')).map(({ value }) => value);
export const getProject = (projectId) => kvs.get(`project:${projectId}`);
export const DEFAULT_SETTINGS = { autoIssues: 'class1', owner: null, dueDays: 7 };
export async function getSettings(projectId) {
  const settings = { ...DEFAULT_SETTINGS, ...(await kvs.get(`settings:${projectId}`)) };
  const owner = settings.owner && (await kvs.get(`person:${projectId}:${settings.owner}`));
  return { ...settings, owner: owner ? { accountId: owner.accountId } : null };
}
/** `ownerId` is an Atlassian account ID, or null for nobody. */
export async function saveSettings(projectId, { ownerId, ...settings }) {
  const owner = ownerId ? await rememberPerson(projectId, { accountId: ownerId }) : null;
  await kvs.set(`settings:${projectId}`, { ...settings, owner, chosen: true });
}
export const getSync = async (projectId) => (await kvs.get(`sync:${projectId}`)) ?? { status: 'never' };
export const saveSync = (projectId, sync) => kvs.set(`sync:${projectId}`, sync);

// --- People

/** Stands in for a person when the app itself acted. */
export const APP = 'app';

/** Saves a person's details and returns the key other records use for them. */
export async function rememberPerson(projectId, { accountId, name }) {
  const known = (await listByPrefix(`person:${projectId}:`)).find(({ value }) => value.accountId === accountId);
  const key = known?.key.split(':')[2] ?? randomUUID();
  await kvs.set(`person:${projectId}:${key}`, { accountId, name: name ?? known?.value.name ?? null, updatedAt: new Date().toISOString() });
  return key;
}

/** Returns a function that turns a person key into a name. */
export async function getNames(projectId) {
  const people = new Map((await listByPrefix(`person:${projectId}:`)).map(({ key, value }) => [key.split(':')[2], value.name]));
  return (key) => (key === APP ? 'RecallRadius' : people.get(key) ?? 'Former user');
}

export const getAllPeople = () => listByPrefix('person:');
export const savePerson = (key, person) => kvs.set(key, person);
export const forgetPerson = (key) => kvs.delete(key);

// --- Inventory. A new version is written in full before it replaces the old one.

export const getInventoryInfo = (projectId) => kvs.get(`inventory:${projectId}`);

export const saveInventoryPart = (projectId, version, part, rows) => kvs.set(`devices:${projectId}:${version}:${part}`, rows);

/** Clears uploads that were started but never finished. */
export async function dropAbandonedUploads(projectId, version) {
  const keep = [version, (await getInventoryInfo(projectId))?.version].map(String);
  const rows = await listByPrefix(`devices:${projectId}:`);
  await deleteKeys(rows.map(({ key }) => key).filter((key) => !keep.includes(key.split(':')[2])));
}

async function readInventoryParts(projectId, version, parts) {
  const devices = [];
  for (let part = 0; part < parts; part++) {
    const rows = await kvs.get(`devices:${projectId}:${version}:${part}`);
    if (!rows) throw new UserError('Part of the equipment list is missing. Import the file again.');
    devices.push(...rows);
  }
  return devices;
}

export async function activateInventory(project, { version, parts, count, sample }) {
  const devices = await readInventoryParts(project.id, version, parts);
  if (devices.length !== count) throw new UserError('The equipment list did not arrive complete. Import the file again.');
  if (new Set(devices.map((d) => d.assetTag)).size !== count) throw new UserError('Two devices share an asset tag. Import the file again.');
  const previous = await getInventoryInfo(project.id);
  await kvs.set(`project:${project.id}`, project);
  await kvs.set(`inventory:${project.id}`, { version, parts, count, sample, importedAt: new Date().toISOString() });
  if (previous && previous.version !== version) await deleteByPrefix(`devices:${project.id}:${previous.version}:`);
}

export async function getInventory(projectId) {
  const info = await getInventoryInfo(projectId);
  return info ? readInventoryParts(projectId, info.version, info.parts) : [];
}

// --- Cases

export const getCase = (projectId, event) => kvs.get(`case:${projectId}:${event}`);
export const getState = async (projectId, event) => (await kvs.get(`state:${projectId}:${event}`)) ?? {};
export const saveState = (projectId, event, state) => kvs.set(`state:${projectId}:${event}`, state);

export async function saveCase(projectId, found, units) {
  const parts = Math.ceil(units.length / ROWS_PER_PART);
  const previous = await getCase(projectId, found.event);
  for (let part = 0; part < parts; part++) {
    await kvs.set(`units:${projectId}:${found.event}:${part}`, units.slice(part * ROWS_PER_PART, (part + 1) * ROWS_PER_PART));
  }
  await kvs.set(`case:${projectId}:${found.event}`, { ...found, parts });
  const stale = [];
  for (let part = parts; part < (previous?.parts ?? 0); part++) stale.push(`units:${projectId}:${found.event}:${part}`);
  await deleteKeys(stale);
}

export async function getUnits(projectId, found) {
  const parts = await Promise.all(Array.from({ length: found.parts }, (_, part) => kvs.get(`units:${projectId}:${found.event}:${part}`)));
  return parts.flatMap((rows) => rows ?? []);
}

export async function deleteCase(projectId, event) {
  await deleteByPrefix(`units:${projectId}:${event}:`);
  await kvs.delete(`case:${projectId}:${event}`);
}

/** Every case in the project with its state and outcomes, read in three sweeps. */
export async function loadCases(projectId) {
  const [cases, states, outcomes] = await Promise.all(
    ['case', 'state', 'outcome'].map((kind) => listByPrefix(`${kind}:${projectId}:`))
  );
  const stateOf = new Map(states.map(({ key, value }) => [key.split(':')[2], value]));
  const outcomesOf = new Map();
  for (const { key, value } of outcomes) {
    const [, , event, hash] = key.split(':');
    if (!outcomesOf.has(event)) outcomesOf.set(event, {});
    outcomesOf.get(event)[hash] = value;
  }
  return cases.map(({ value }) => ({ found: value, state: stateOf.get(value.event) ?? {}, outcomes: outcomesOf.get(value.event) ?? {} }));
}

export async function getOutcomes(projectId, event) {
  const rows = await listByPrefix(`outcome:${projectId}:${event}:`);
  return Object.fromEntries(rows.map(({ key, value }) => [key.split(':')[3], value]));
}

export const saveOutcome = (projectId, event, assetTag, outcome) => kvs.set(`outcome:${projectId}:${event}:${hashTag(assetTag)}`, outcome);

// --- History

export const addLog = (projectId, event, entry) => {
  const at = new Date().toISOString();
  return kvs.set(`log:${projectId}:${event}:${at.replace(/\D/g, '')}:${randomUUID().slice(0, 8)}`, { ...entry, at });
};
export const getLog = async (projectId, event) =>
  (await listByPrefix(`log:${projectId}:${event}:`)).map(({ value }) => value).sort((a, b) => b.at.localeCompare(a.at));

// --- Issue links

/** Reserves the right to create the issue for a case. False means someone else got there first. */
export async function reserveIssue(projectId, event) {
  try {
    await kvs.set(`reserve:${projectId}:${event}`, true, { keyPolicy: 'FAIL_IF_EXISTS', ttl: { value: 1, unit: 'MINUTES' } });
    return true;
  } catch (error) {
    if (/exist/i.test(`${error.code} ${error.message}`)) return false;
    throw error;
  }
}
export const releaseIssue = (projectId, event) => kvs.delete(`reserve:${projectId}:${event}`);
export const linkIssue = (issueId, projectId, event) => kvs.set(`issue:${issueId}`, { projectId, event });
export const findByIssue = (issueId) => kvs.get(`issue:${issueId}`);

/** Removes everything stored for a project. Jira issues are left alone. */
export async function deleteProjectData(projectId) {
  const links = (await listByPrefix('issue:')).filter(({ value }) => value.projectId === projectId).map(({ key }) => key);
  await deleteKeys(links);
  for (const kind of ['devices', 'units', 'case', 'state', 'outcome', 'log', 'reserve', 'person']) await deleteByPrefix(`${kind}:${projectId}:`);
  await deleteKeys(['inventory', 'settings', 'sync', 'project'].map((kind) => `${kind}:${projectId}`));
}

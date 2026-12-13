// Runs the real entry points against in-memory storage, a fake Jira and fake FDA answers.
import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

const data = new Map();
const queued = [];
const jiraCalls = [];
let denied = new Set();
let recalls = [];
let issueStatus = 'new';
let syncAtCreation;
let classification = 'Class I';
let reported = [];
let accountChanges = [];

const kvs = {
  get: async (key) => structuredClone(data.get(key)),
  set: async (key, value, options) => {
    if (options?.keyPolicy === 'FAIL_IF_EXISTS' && data.has(key)) throw Object.assign(new Error('Key already exists'), { code: 'KEY_ALREADY_EXISTS' });
    data.set(key, structuredClone(value));
  },
  delete: async (key) => void data.delete(key),
  query: () => {
    let prefix;
    const builder = {
      where: (_, condition) => ((prefix = condition), builder),
      limit: () => builder,
      cursor: () => builder,
      getMany: async () => ({ results: [...data].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value: structuredClone(value) })) }),
    };
    return builder;
  },
};

const reply = (status, body) => ({ ok: status < 400, status, json: async () => body });
async function requestJira(path, { method = 'GET', body } = {}) {
  jiraCalls.push({ method, path, body: body && JSON.parse(body) });
  if (path.includes('/mypermissions')) {
    const permission = path.split('permissions=')[1];
    return reply(200, { permissions: { [permission]: { havePermission: !denied.has(permission) } } });
  }
  if (path.endsWith('/myself')) return reply(200, { accountId: 'u1', displayName: 'Sam Lee' });
  if (path.includes('/issuetypes/3')) {
    return reply(200, { fields: [{ fieldId: 'priority', allowedValues: [{ id: 'p1' }, { id: 'p2' }] }, { fieldId: 'duedate' }, { fieldId: 'labels' }, { fieldId: 'assignee' }] });
  }
  if (path.includes('/rest/api/3/user?')) return path.endsWith('gone') ? reply(404) : reply(200, { displayName: 'Sam Park' });
  if (path.includes('/assignable/search')) return reply(200, [{ accountId: 'owner1' }]);
  if (path.includes('/issuetypes')) return reply(200, { issueTypes: [{ id: '9', name: 'Subtask', subtask: true }, { id: '3', name: 'Task', subtask: false }] });
  if (path.endsWith('/rest/api/3/issue')) {
    syncAtCreation = data.get('sync:10')?.status;
    return reply(201, { id: '500', key: 'BIO-1' });
  }
  if (path.includes('fields=status')) return reply(200, { fields: { status: { statusCategory: { key: issueStatus } } } });
  if (path.endsWith('/transitions') && method === 'GET') return reply(200, { transitions: [{ id: '31', to: { statusCategory: { key: 'done' } } }, { id: '11', to: { statusCategory: { key: 'new' } } }] });
  if (path.endsWith('/transitions')) {
    issueStatus = JSON.parse(body).transition.id === '31' ? 'done' : 'new';
    return reply(204);
  }
  if (path.endsWith('/comment')) return reply(201, {});
  if (path.includes('/project/')) return reply(200, { id: '10', key: 'BIO' });
  throw new Error(`Unexpected Jira call: ${method} ${path}`);
}

const client = { requestJira };
mock.module('@forge/kvs', { namedExports: { kvs, WhereConditions: { beginsWith: (prefix) => prefix } } });
mock.module('@forge/events', { namedExports: { Queue: class { push = async (event) => void queued.push(event); } } });
mock.module('@forge/resolver', {
  defaultExport: class {
    handlers = {};
    define(name, handler) { this.handlers[name] = handler; }
    getDefinitions() { return this.handlers; }
  },
});
mock.module('@forge/api', {
  defaultExport: { asUser: () => client, asApp: () => client },
  namedExports: {
    privacy: { reportPersonalData: async (accounts) => { reported.push(...accounts); return accountChanges; } },
    route: (strings, ...values) => String.raw({ raw: strings }, ...values.map(encodeURIComponent)),
    fetch: async (url) => {
      const isClass = url.includes('/enforcement.json');
      const results = isClass ? [{ event_id: '900', classification }] : url.includes('res_event_number') ? recalls : recalls.filter((r) => r.recall_status !== 'Terminated');
      return results.length ? reply(200, { meta: { results: { total: results.length } }, results }) : reply(404);
    },
  },
});

const app = await import('../src/index.js');

const recall = (changes) => ({
  res_event_number: '900', product_res_number: 'Z-0001-2026', cfres_id: '1', recall_status: 'Open, Classified', event_date_posted: '2026-11-01',
  recalling_firm: 'Acme Medical Inc', product_description: 'Acme infusion pump, Model AP-5000', code_info: 'Serial Numbers: SN100200, SN100201',
  reason_for_recall: 'The pump may stop.', action: 'Stop using the pump.', ...changes,
});
const device = (assetTag, serial) => ({ assetTag, name: 'Pump', manufacturer: 'Acme Medical', model: 'AP-5000', serial, location: 'ICU' });
const context = { extension: { project: { id: '10', key: 'BIO' }, issue: { id: '500' } } };
const screen = (name, payload) => app.screens[name]({ payload, context });

async function importDevices(rows) {
  const version = Date.now() + data.size;
  assert.deepEqual(await screen('importPart', { version, part: 0, rows }), { ok: true, data: null });
  return screen('importFinish', { version, parts: 1, count: rows.length, sample: false });
}
const runQueued = async () => { while (queued.length) await app.runScan(queued.shift()); };

beforeEach(() => {
  data.clear();
  queued.length = 0;
  jiraCalls.length = 0;
  denied = new Set();
  recalls = [recall()];
  issueStatus = 'new';
  classification = 'Class I';
  reported = [];
  accountChanges = [];
});

const MANUAL = { autoIssues: 'off', dueDays: 7 };
const created = () => jiraCalls.filter((c) => c.method === 'POST' && c.path.endsWith('/issue'));
const check = async () => { await app.dailyCheck(); await runQueued(); };

test('takes a recall from import to closure', async () => {
  await screen('saveSettings', MANUAL);
  assert.equal((await importDevices([device('A1', 'SN100200'), device('A2', 'SN999999'), device('A3', '')])).ok, true);
  await runQueued();

  const { data: view } = await screen('dashboard');
  assert.equal(view.sync.status, 'done');
  assert.equal(view.cases.length, 1);
  assert.deepEqual(view.cases[0].counts, { affected: 1, review: 1, not_listed: 1 });
  assert.equal(view.cases[0].classification, 'Class I');
  assert.deepEqual(view.devices, { affected: 1, reviewOnly: 1 });

  assert.deepEqual(await screen('openIssue', { event: '900' }), { ok: true, data: { id: '500', key: 'BIO-1' } });
  await screen('openIssue', { event: '900' });
  assert.equal(jiraCalls.filter((c) => c.method === 'POST' && c.path.endsWith('/issue')).length, 1, 'one issue per recall');

  assert.match((await screen('close', { event: '900' })).error, /2 of 2 devices/);
  assert.match((await screen('record', { event: '900', assetTags: ['A1'], outcome: 'corrected', note: ' ' })).error, /note/);
  assert.match((await screen('record', { event: '900', assetTags: ['A2'], outcome: 'corrected', note: 'x' })).error, /does not need/);
  assert.match((await screen('record', { event: '900', assetTags: ['A1'], outcome: 'toString', note: 'x' })).error, /Choose an outcome/);
  assert.equal((await screen('record', { event: '900', assetTags: ['A1', 'A3'], outcome: 'corrected', note: 'WO 12' })).ok, true);
  assert.deepEqual(await screen('close', { event: '900' }), { ok: true, data: { issueDone: true } });

  const comment = jiraCalls.find((c) => c.path.endsWith('/comment'));
  assert.match(JSON.stringify(comment.body), /all 2 devices accounted for.*WO 12.*Sam Lee, \d{4}-\d\d-\d\d \d\d:\d\d UTC/);
  const { data: panel } = await screen('issueCase');
  assert.equal(panel.progress.status, 'closed');
});

test('reopens a device that was cleared before the FDA named it', async () => {
  recalls = [recall({ code_info: 'See manufacturer notice for affected units' })];
  await importDevices([device('A1', 'SN100200')]);
  await runQueued();
  await screen('openIssue', { event: '900' });
  await screen('record', { event: '900', assetTags: ['A1'], outcome: 'not_affected', note: 'Checked label' });
  assert.equal((await screen('case', { event: '900' })).data.progress.outstanding, 0);

  recalls = [recall()];
  await app.dailyCheck();
  await runQueued();
  assert.equal((await screen('case', { event: '900' })).data.progress.outstanding, 1);
});

test('comments on the work item when a later check finds more devices', async () => {
  await importDevices([device('A1', 'SN100200')]);
  await runQueued();
  await screen('openIssue', { event: '900' });
  await importDevices([device('A1', 'SN100200'), device('A2', 'SN100201')]);
  await runQueued();
  const comment = jiraCalls.find((c) => c.path.endsWith('/comment'));
  assert.match(JSON.stringify(comment.body), /1 device that needs a decision for recall 900/);
});

test('opens an urgent, assigned and dated work item for an affected Class I device', async () => {
  await screen('saveSettings', { autoIssues: 'class1', dueDays: 3, owner: 'owner1' });
  await importDevices([device('A1', 'SN100200')]);
  await runQueued();
  await check();
  assert.equal(created().length, 1, 'one issue, however often the check runs');
  assert.equal(syncAtCreation, 'running', 'the check is not finished until its work items exist');
  const { fields } = created()[0].body;
  assert.deepEqual(fields.priority, { id: 'p1' });
  assert.deepEqual(fields.assignee, { accountId: 'owner1' });
  assert.deepEqual(fields.labels, ['device-recall', 'fda-class-i']);
  assert.equal(fields.duedate, new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10));
});

test('opens nothing by itself for other classes, when switched off, or for the sample', async () => {
  classification = 'Class II';
  await importDevices([device('A1', 'SN100200')]);
  await runQueued();
  assert.equal(created().length, 0);
  await screen('openIssue', { event: '900' });
  assert.deepEqual(created()[0].body.fields.priority, { id: 'p2' }, 'not the same priority as Class I');
  data.clear();
  jiraCalls.length = 0;
  classification = 'Class I';
  await importDevices([device('A1', 'SN100200')]);
  await screen('saveSettings', MANUAL);
  await check();
  assert.equal(created().length, 0);

  data.clear();
  await screen('importPart', { version: 1, part: 0, rows: [device('A1', 'SN100200')] });
  await screen('importFinish', { version: 1, parts: 1, count: 1, sample: true });
  await runQueued();
  assert.equal(created().length, 0);
});

test('keeps a case when the FDA ends the recall or leaves it out of its answer', async () => {
  await screen('saveSettings', MANUAL);
  await importDevices([device('A1', 'SN100200')]);
  await runQueued();
  recalls = [recall({ recall_status: 'Terminated' })];
  await check();
  let { data: view } = await screen('dashboard');
  assert.equal(view.cases[0].ended, true);
  assert.equal(view.cases[0].progress.outstanding, 1);
  recalls = [];
  await check();
  ({ data: view } = await screen('dashboard'));
  assert.equal(view.cases.length, 1);
});

test('drops an untouched case when the device is no longer owned', async () => {
  await screen('saveSettings', MANUAL);
  await importDevices([device('A1', 'SN100200')]);
  await runQueued();
  await importDevices([device('B1', 'SN777777')]);
  await runQueued();
  assert.equal((await screen('dashboard')).data.cases.length, 0);
});

test('locks a closed recall, reopens it with a reason and keeps the history', async () => {
  await screen('saveSettings', MANUAL);
  await importDevices([device('A1', 'SN100200')]);
  await runQueued();
  const record = (outcome, note) => screen('record', { event: '900', assetTags: ['A1'], outcome, note });
  await record('quarantined', '');
  await record('corrected', 'WO 12');
  assert.equal((await screen('close', { event: '900' })).ok, true);
  assert.equal(created().length, 1, 'closing opens a work item to hold the record');
  assert.equal(issueStatus, 'done');
  assert.match((await record('removed', 'x')).error, /is closed/);

  assert.match((await screen('reopen', { event: '900', reason: ' ' })).error, /Say why/);
  assert.deepEqual(await screen('reopen', { event: '900', reason: 'Wrong pump' }), { ok: true, data: { issueMoved: true } });
  assert.equal(issueStatus, 'new');
  assert.equal((await record('removed', 'RMA 7')).ok, true);

  const { history } = (await screen('case', { event: '900' })).data;
  assert.deepEqual(history.map((h) => h.type).sort(), ['closed', 'outcome', 'outcome', 'outcome', 'reopened']);
  assert.ok(history.some((h) => h.outcome === 'corrected' && h.devices[0].before === 'quarantined'));
});

test('reopens a closed recall when a check finds another device', async () => {
  await screen('saveSettings', MANUAL);
  await importDevices([device('A1', 'SN100200')]);
  await runQueued();
  await screen('record', { event: '900', assetTags: ['A1'], outcome: 'corrected', note: 'WO 12' });
  await screen('close', { event: '900' });
  await importDevices([device('A1', 'SN100200'), device('A2', 'SN100201')]);
  await runQueued();
  const { data: found } = await screen('case', { event: '900' });
  assert.equal(found.closed, null);
  assert.equal(found.progress.outstanding, 1);
  assert.equal(issueStatus, 'new');
});

test('refuses people without the right permission', async () => {
  denied = new Set(['ADMINISTER_PROJECTS', 'EDIT_ISSUES']);
  for (const name of ['importPart', 'importFinish', 'saveSettings', 'deleteData']) assert.match((await screen(name, {})).error, /administrators/);
  for (const name of ['record', 'close', 'reopen', 'scan']) assert.match((await screen(name, { event: '900' })).error, /permission to edit/);
  denied.add('BROWSE_PROJECTS');
  assert.match((await screen('dashboard')).error, /do not have access/);
});

test('does not replace equipment while a check is reading it', async () => {
  await importDevices([device('A1', 'SN100200')]);
  assert.match((await importDevices([device('B1', 'SN100201')])).error, /Wait for the recall check/);
  assert.deepEqual((await screen('inventory')).data.map((d) => d.assetTag), ['A1']);
});

test('keeps the last results and says so when the FDA service fails', async (t) => {
  t.mock.method(console, 'error', () => {});
  await importDevices([device('A1', 'SN100200')]);
  await runQueued();
  recalls = null; // makes the fake service throw
  await app.dailyCheck();
  await runQueued();
  const { data: view } = await screen('dashboard');
  assert.equal(view.sync.status, 'failed');
  assert.equal(view.cases.length, 1);
});

test('answers agent questions with evidence and a caution', async () => {
  await importDevices([device('A1', 'SN100200')]);
  await runQueued();
  const list = await app.listRecallsAction({});
  assert.equal(list.data.recalls[0].event, '900');
  const detail = await app.getRecallAction({ projectKey: 'BIO', recallEvent: '900' });
  assert.match(detail.data.units[0].evidence, /SN100200/);
  const check = await app.checkDeviceAction({ manufacturer: 'Acme Medical', model: 'AP-5000', serial: 'SN100201' });
  assert.equal(check.data.matches[0].verdict, 'affected');
  assert.equal(check.data.matches[0].classification, 'Class I');
  assert.match(check.data.caution, /not proof/);
});

test('an agent can record an outcome only with the code from its own preview', async () => {
  await importDevices([device('A1', 'SN100200')]);
  await runQueued();
  const wanted = { recallEvent: '900', assetTag: 'A1', outcome: 'removed', note: 'RMA 7' };
  const outcome = async () => (await screen('case', { event: '900' })).data.units[0].outcome;
  const { data: preview } = await app.recordOutcomeAction(wanted);
  assert.equal(preview.saved, false);
  assert.equal(preview.wouldRecord.serial, 'SN100200');
  assert.equal(await outcome(), null);
  const { data: changed } = await app.recordOutcomeAction({ ...wanted, note: 'RMA 8', confirmation: preview.confirmation });
  assert.equal(changed.saved, false, 'a code does not cover a different note');
  const { data: saved } = await app.recordOutcomeAction({ ...wanted, confirmation: preview.confirmation });
  assert.equal(saved.saved, true);
  assert.equal(saved.recorded, 'Returned or disposed of');
  assert.equal((await outcome()).note, 'RMA 7');
});

test('tells an agent in words whether a recall can be closed', async () => {
  await importDevices([device('A1', 'SN100200')]);
  await runQueued();
  const record = async (outcome) => {
    const wanted = { recallEvent: '900', assetTag: 'A1', outcome, note: 'WO 1' };
    const { data: preview } = await app.recordOutcomeAction(wanted);
    return (await app.recordOutcomeAction({ ...wanted, confirmation: preview.confirmation })).data;
  };
  const left = async () => (await app.getRecallAction({ recallEvent: '900' })).data.left;
  const paused = await record('quarantined');
  assert.equal(paused.final, false);
  assert.match(paused.left, /^1 of 1 devices still need/);
  assert.equal(await left(), paused.left);
  assert.match((await record('corrected')).left, /can be closed/);
  await screen('close', { event: '900' });
  assert.equal(await left(), 'This recall is closed.');
});

test('deletes everything it stored', async () => {
  await importDevices([device('A1', 'SN100200')]);
  await runQueued();
  await screen('openIssue', { event: '900' });
  assert.equal((await screen('deleteData')).ok, true);
  assert.deepEqual([...data.keys()], []);
});

test('keeps names in one place, refreshes changed accounts and erases closed ones', async () => {
  await screen('saveSettings', { ...MANUAL, owner: 'owner1' });
  await importDevices([device('A1', 'SN100200')]);
  await runQueued();
  await screen('record', { event: '900', assetTags: ['A1'], outcome: 'corrected', note: 'WO 12' });
  await screen('close', { event: '900' });
  for (const [key, value] of data) {
    if (!key.startsWith('person:')) assert.doesNotMatch(JSON.stringify(value), /Sam Lee|"u1"|owner1/, key);
  }
  const names = async () => {
    const { data: view } = await screen('case', { event: '900' });
    return [view.closed.by, view.units[0].outcome.by, ...view.history.map((h) => h.by)];
  };
  assert.deepEqual(new Set(await names()), new Set(['Sam Lee']));

  accountChanges = [{ accountId: 'u1', status: 'updated' }];
  await app.reportPeople();
  assert.deepEqual(reported.map((r) => r.accountId).sort(), ['owner1', 'u1']);
  assert.deepEqual(new Set(await names()), new Set(['Sam Park']));

  accountChanges = [{ accountId: 'u1', status: 'closed' }, { accountId: 'owner1', status: 'closed' }];
  await app.reportPeople();
  assert.deepEqual(new Set(await names()), new Set(['Former user']));
  const { data: view } = await screen('dashboard');
  assert.equal(view.settings.owner, null);
  assert.equal(view.cases[0].progress.status, 'closed', 'the record itself stays');

  reported = [];
  await app.reportPeople();
  assert.deepEqual(reported, [], 'nobody is left to report');
});

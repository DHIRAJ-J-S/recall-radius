// Runs the real entry points against in-memory storage, a fake Jira and fake FDA answers.
import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

const data = new Map();
const queued = [];
const jiraCalls = [];
let denied = new Set();
let recalls = [];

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
  if (path.includes('/issuetypes')) return reply(200, { issueTypes: [{ id: '9', name: 'Subtask', subtask: true }, { id: '3', name: 'Task', subtask: false }] });
  if (path.endsWith('/rest/api/3/issue')) return reply(201, { id: '500', key: 'BIO-1' });
  if (path.includes('fields=status')) return reply(200, { fields: { status: { statusCategory: { key: 'new' } } } });
  if (path.endsWith('/transitions') && method === 'GET') return reply(200, { transitions: [{ id: '31', to: { statusCategory: { key: 'done' } } }] });
  if (path.endsWith('/transitions')) return reply(204);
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
    route: (strings, ...values) => String.raw({ raw: strings }, ...values.map(encodeURIComponent)),
    fetch: async (url) => {
      const isClass = url.includes('/enforcement.json');
      const results = isClass ? [{ event_id: '900', classification: 'Class I' }] : recalls;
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
});

test('takes a recall from import to closure', async () => {
  assert.equal((await importDevices([device('A1', 'SN100200'), device('A2', 'SN999999'), device('A3', '')])).ok, true);
  await runQueued();

  const { data: view } = await screen('dashboard');
  assert.equal(view.sync.status, 'done');
  assert.equal(view.cases.length, 1);
  assert.deepEqual(view.cases[0].counts, { affected: 1, review: 1, not_listed: 1 });
  assert.equal(view.cases[0].classification, 'Class I');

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
  assert.match(JSON.stringify(comment.body), /all 2 devices accounted for.*WO 12.*Sam Lee/);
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
  assert.match(JSON.stringify(comment.body), /1 more device to recall 900/);
});

test('opens work items by itself only when that is switched on', async () => {
  await importDevices([device('A1', 'SN100200')]);
  await runQueued();
  const created = () => jiraCalls.filter((c) => c.method === 'POST' && c.path.endsWith('/issue')).length;
  assert.equal(created(), 0);
  await screen('saveSettings', { autoIssues: true });
  await app.dailyCheck();
  await runQueued();
  assert.equal(created(), 1);
});

test('refuses people without the right permission', async () => {
  denied = new Set(['ADMINISTER_PROJECTS', 'EDIT_ISSUES']);
  for (const name of ['importPart', 'importFinish', 'saveSettings', 'deleteData']) assert.match((await screen(name, {})).error, /administrators/);
  for (const name of ['record', 'close', 'scan']) assert.match((await screen(name, { event: '900' })).error, /permission to edit/);
  denied.add('BROWSE_PROJECTS');
  assert.match((await screen('dashboard')).error, /do not have access/);
});

test('does not replace equipment while a check is reading it', async () => {
  await importDevices([device('A1', 'SN100200')]);
  assert.match((await importDevices([device('B1', 'SN100201')])).error, /Wait for the recall check/);
  assert.deepEqual((await screen('inventory')).data.map((d) => d.assetTag), ['A1']);
});

test('keeps the last results and says so when the FDA service fails', async () => {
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
  assert.match(check.data.caution, /not proof/);
  const recorded = await app.recordOutcomeAction({ recallEvent: '900', assetTag: 'A1', outcome: 'removed', note: 'RMA 7' });
  assert.deepEqual(recorded, { ok: true, data: { assetTag: 'A1', recorded: 'Returned or disposed of' } });
});

test('deletes everything it stored', async () => {
  await importDevices([device('A1', 'SN100200')]);
  await runQueued();
  await screen('openIssue', { event: '900' });
  assert.equal((await screen('deleteData')).ok, true);
  assert.deepEqual([...data.keys()], []);
});

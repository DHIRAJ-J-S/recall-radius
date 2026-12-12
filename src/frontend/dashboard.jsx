import { showFlag } from '@forge/bridge';
import ForgeReconciler, {
  Box, Button, ButtonGroup, DynamicTable, EmptyState, ErrorMessage, FilePicker, Heading, Inline, Label, Link, List, ListItem, LoadingButton, Lozenge,
  Modal, ModalBody, ModalFooter, ModalHeader, ModalTitle, ModalTransition, Pressable, SectionMessage, Select,
  Spinner, Stack, Strong, Tab, TabList, TabPanel, Tabs, Text, TextArea, Textfield, UserPicker, xcss,
} from '@forge/react';
import React, { useCallback, useEffect, useState } from 'react';
import { decodeFile, isIdentifiable, parseInventory } from '../csv.js';
import { OUTCOMES } from '../progress.js';
import { SAMPLE_CSV } from '../sample.js';
import { DeviceTable, Progress, RecallClass, Verdict, call, formatDate, sortKey } from './shared.jsx';

const PART = 300;
const POLL_MS = 4000;

const card = xcss({
  padding: 'space.200', borderRadius: 'radius.large', borderWidth: 'border.width', borderStyle: 'solid', borderColor: 'color.border', width: '100%',
});
const titleButton = xcss({ padding: 'space.0', backgroundColor: 'color.background.neutral.subtle', textAlign: 'start', width: '100%' });
const page = xcss({ paddingBlock: 'space.200' });

const notify = (title, type = 'success', description) =>
  showFlag({ id: `${title}-${Date.now()}`, title, type, description, isAutoDismiss: type === 'success' });

/** Runs an action, reports a failure, and says whether it worked. */
function useAction() {
  const [busy, setBusy] = useState('');
  const run = async (name, work) => {
    setBusy(name);
    try {
      await work();
      return true;
    } catch (error) {
      notify('That did not work', 'error', error.message);
      return false;
    } finally {
      setBusy('');
    }
  };
  return [busy, run];
}

async function upload(devices, sample) {
  const version = Date.now();
  const parts = Math.ceil(devices.length / PART);
  for (let part = 0; part < parts; part++) {
    await call('importPart', { version, part, rows: devices.slice(part * PART, (part + 1) * PART) });
  }
  await call('importFinish', { version, parts, count: devices.length, sample });
}

// --- Recalls

const Figure = ({ value, label }) => (
  <Box xcss={card}>
    <Stack space="space.050">
      <Heading size="large">{String(value)}</Heading>
      <Text color="color.text.subtle">{label}</Text>
    </Stack>
  </Box>
);

const STATUS = { new: 'Not started', in_progress: 'In progress', closed: 'Closed' };
const CLASS_RANK = { 'Class I': 1, 'Class II': 2, 'Class III': 3 };
const isClosed = (c) => c.progress.status === 'closed';
const VIEWS = [
  { value: 'act', label: 'Act now', keep: (c) => !isClosed(c) && c.progress.urgent > 0, empty: 'No device is waiting for action. Check the recalls that need review.' },
  { value: 'review', label: 'Needs review', keep: (c) => !isClosed(c) && !c.progress.urgent, empty: 'Nothing needs review.' },
  { value: 'closed', label: 'Closed', keep: isClosed, empty: 'No recall has been closed yet.' },
];

function RecallList({ cases, devices, onOpen }) {
  const [chosen, setChosen] = useState(null);
  const view = VIEWS.find((v) => v.value === chosen) ?? VIEWS.find((v) => cases.some(v.keep)) ?? VIEWS[0];
  const shown = cases.filter(view.keep);
  const head = {
    cells: [
      { key: 'class', content: 'Class', isSortable: true, width: 10 },
      { key: 'recall', content: 'Recall', isSortable: true, width: 36 },
      { key: 'affected', content: 'Affected', isSortable: true, width: 9 },
      { key: 'review', content: 'Needs review', isSortable: true, width: 11 },
      { key: 'progress', content: 'Progress', isSortable: true, width: 20 },
      { key: 'issue', content: 'Work item', width: 14 },
    ],
  };
  const rows = shown.map((c) => ({
    key: c.event,
    cells: [
      { key: sortKey('class', CLASS_RANK[c.classification] ?? 4), content: <RecallClass value={c.classification} /> },
      {
        key: sortKey('recall', c.title),
        content: (
          <Stack space="space.050">
            <Pressable xcss={titleButton} onClick={() => onOpen(c.event)}><Text color="color.link" weight="medium">{c.title}</Text></Pressable>
            {c.isNew && <Lozenge appearance="new">New since the last check</Lozenge>}
            <Text size="small" color="color.text.subtle">{`${c.firm}, posted ${formatDate(c.posted)}`}</Text>
          </Stack>
        ),
      },
      { key: sortKey('affected', c.counts.affected), content: <Text>{String(c.counts.affected)}</Text> },
      { key: sortKey('review', c.counts.review), content: <Text>{String(c.counts.review)}</Text> },
      { key: sortKey('progress', c.progress.total ? Math.round((100 * c.progress.resolved) / c.progress.total) : 100), content: <Progress progress={c.progress} /> },
      {
        key: 'issue',
        content: (
          <Stack space="space.050">
            {c.issue && <Link href={`/browse/${c.issue.key}`} openNewTab>{c.issue.key}</Link>}
            <Text size="small">{STATUS[c.progress.status]}</Text>
          </Stack>
        ),
      },
    ],
  }));
  return (
    <Stack space="space.300">
      <Inline space="space.200">
        <Figure value={devices.affected} label={devices.affected === 1 ? 'affected device needs action' : 'affected devices need action'} />
        <Figure value={devices.reviewOnly} label={devices.reviewOnly === 1 ? 'more device needs a person to check it' : 'more devices need a person to check them'} />
        <Figure value={cases.filter((c) => !isClosed(c)).length} label="open recalls touch your equipment" />
      </Inline>
      <ButtonGroup label="Filter recalls">
        {VIEWS.map((v) => (
          <Button key={v.value} isSelected={view.value === v.value} onClick={() => setChosen(v.value)}>{`${v.label} (${cases.filter(v.keep).length})`}</Button>
        ))}
      </ButtonGroup>
      <DynamicTable
        key={view.value}
        label="Recalls on your equipment"
        head={head}
        rows={rows}
        rowsPerPage={10}
        emptyView={<Box padding="space.200"><Text>{view.empty}</Text></Box>}
      />
    </Stack>
  );
}

const PREVIEW = 320;

/** Long FDA text, cut short until someone asks for all of it. */
function LongText({ children }) {
  const [open, setOpen] = useState(false);
  if (children.length <= PREVIEW + 80) return <Text>{children}</Text>;
  return (
    <Stack space="space.050" alignInline="start">
      <Text>{open ? children : `${children.slice(0, children.lastIndexOf(' ', PREVIEW))}…`}</Text>
      <Button appearance="link" spacing="none" onClick={() => setOpen(!open)}>{open ? 'Show less' : 'Show all of the FDA text'}</Button>
    </Stack>
  );
}

function ReopenDialog({ event, onClose, onDone }) {
  const [reason, setReason] = useState('');
  const [busy, run] = useAction();
  const save = async () => {
    const worked = await run('reopen', async () => {
      const { issueMoved } = await call('reopen', { event, reason });
      if (issueMoved) notify('Recall reopened');
      else notify('Recall reopened', 'warning', 'Its work item could not be moved out of done. Move it in Jira.');
    });
    if (worked) await onDone();
  };
  return (
    <Modal onClose={onClose}>
      <ModalHeader><ModalTitle>Reopen this recall?</ModalTitle></ModalHeader>
      <ModalBody>
        <Stack space="space.050">
          <Label labelFor="reason">Why is it being reopened? (required)</Label>
          <TextArea id="reason" value={reason} maxLength={1000} onChange={(e) => setReason(e.target.value)} />
        </Stack>
      </ModalBody>
      <ModalFooter>
        <Button appearance="subtle" onClick={onClose}>Cancel</Button>
        <LoadingButton appearance="primary" isDisabled={!reason.trim()} isLoading={busy === 'reopen'} onClick={save}>Reopen recall</LoadingButton>
      </ModalFooter>
    </Modal>
  );
}

function historyLine({ type, by, note, outcome, devices }) {
  if (type === 'closed') return `${by} closed the recall.`;
  if (type === 'reopened') return `${by} reopened the recall. ${note}`;
  const changed = devices.filter((d) => d.before && d.before !== outcome);
  const tags = devices.slice(0, 5).map((d) => d.assetTag).join(', ') + (devices.length > 5 ? ` and ${devices.length - 5} more` : '');
  const was = changed.length === 1 && devices.length === 1 ? ` (was: ${OUTCOMES[changed[0].before].label})` : '';
  return `${by} recorded “${OUTCOMES[outcome].label}”${was} for ${tags}.${note ? ` ${note}` : ''}`;
}

function History({ entries }) {
  const [all, setAll] = useState(false);
  if (!entries.length) return null;
  return (
    <Stack space="space.100" alignInline="start">
      <Heading size="small">History</Heading>
      {(all ? entries : entries.slice(0, 5)).map((entry) => (
        <Stack key={`${entry.at}${entry.type}`} space="space.0">
          <Text>{historyLine(entry)}</Text>
          <Text size="small" color="color.text.subtlest">{new Date(entry.at).toLocaleString()}</Text>
        </Stack>
      ))}
      {entries.length > 5 && <Button appearance="link" spacing="none" onClick={() => setAll(!all)}>{all ? 'Show less' : `Show all ${entries.length}`}</Button>}
    </Stack>
  );
}

function RecallDetail({ event, canWork, onBack, onChanged }) {
  const [recall, setRecall] = useState(null);
  const [error, setError] = useState('');
  const [reopening, setReopening] = useState(false);
  const [busy, run] = useAction();
  const load = useCallback(() => call('case', { event }).then(setRecall), [event]);
  useEffect(() => {
    load().catch((problem) => setError(problem.message));
  }, [load]);
  const refresh = async () => {
    await load();
    await onChanged();
  };

  const back = <Button appearance="subtle" iconBefore="arrow-left" onClick={onBack}>All recalls</Button>;
  if (error) return <Stack space="space.200" alignInline="start">{back}<SectionMessage appearance="error"><Text>{error}</Text></SectionMessage></Stack>;
  if (!recall) return <Spinner label="Loading recall" />;

  const { progress, issue, closed } = recall;
  const finished = isClosed(recall);
  const left = progress.outstanding;
  const openIssue = () =>
    run('issue', async () => {
      const created = await call('openIssue', { event });
      notify(`Opened ${created.key}`);
      await refresh();
    });
  const close = () =>
    run('close', async () => {
      const { issueDone } = await call('close', { event });
      if (issueDone) notify('Recall closed');
      else notify('Recall closed', 'warning', 'Its work item could not be moved to a done status. Move it in Jira.');
      await refresh();
    });

  return (
    <Stack space="space.300">
      <Inline spread="space-between" alignBlock="center">
        {back}
        {canWork && !finished && (
          <Inline space="space.150" alignBlock="center">
            {left > 0 && <Text color="color.text.subtle">{`Record ${left === 1 ? 'a final outcome for 1 device' : `final outcomes for ${left} devices`} to close`}</Text>}
            <ButtonGroup label="Recall actions">
              {!issue && <LoadingButton appearance={left ? 'primary' : 'default'} isLoading={busy === 'issue'} onClick={openIssue}>Open work item</LoadingButton>}
              <LoadingButton appearance={left ? 'default' : 'primary'} isDisabled={left > 0} isLoading={busy === 'close'} onClick={close}>Close recall</LoadingButton>
            </ButtonGroup>
          </Inline>
        )}
        {canWork && finished && <Button onClick={() => setReopening(true)}>Reopen recall</Button>}
      </Inline>
      <Stack space="space.100">
        <Heading size="large">{recall.title}</Heading>
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <RecallClass value={recall.classification} />
          <Text>{`${recall.firm}, FDA event ${recall.event}, posted ${formatDate(recall.posted)}`}</Text>
          {issue && <Link href={`/browse/${issue.key}`} openNewTab>{issue.key}</Link>}
        </Inline>
      </Stack>
      {finished && <SectionMessage appearance="success"><Text>{`Closed by ${closed.by} on ${formatDate(closed.at)}.`}</Text></SectionMessage>}
      {recall.ended && !finished && (
        <SectionMessage appearance="information" title="The FDA has ended this recall">
          <Text>That does not show that your devices were fixed. The recall stays open here until each one has an outcome.</Text>
        </SectionMessage>
      )}
      <SectionMessage appearance={recall.classification === 'Class I' ? 'error' : 'warning'} title="Why it was recalled">
        <Text>{recall.reason || 'The FDA record gives no reason.'}</Text>
      </SectionMessage>
      <Progress progress={progress} />
      <DeviceTable event={event} units={recall.units} canWork={canWork && !finished} onSaved={refresh} />
      <Stack space="space.100">
        <Heading size="small">What the FDA record says to do</Heading>
        <LongText>{recall.action || 'The record gives no instructions. Contact the manufacturer.'}</LongText>
        <Inline space="space.100" shouldWrap>
          <Text color="color.text.subtle">FDA records:</Text>
          {recall.recalls.slice(0, 12).map((r) => <Link key={r.number} href={r.url} openNewTab>{r.number}</Link>)}
          {recall.recalls.length > 12 && <Text color="color.text.subtle">{`and ${recall.recalls.length - 12} more`}</Text>}
        </Inline>
      </Stack>
      <History entries={recall.history} />
      <ModalTransition>
        {reopening && <ReopenDialog event={event} onClose={() => setReopening(false)} onDone={async () => { await refresh(); setReopening(false); }} />}
      </ModalTransition>
    </Stack>
  );
}

// --- Equipment

/** Says which devices can be imported but not matched well, before anyone relies on the result. */
function ImportWarnings({ devices }) {
  const unknown = devices.filter((d) => !isIdentifiable(d));
  const unnumbered = devices.filter((d) => isIdentifiable(d) && !d.serial && !d.lot && !d.udi.includes('(21)') && !d.udi.includes('(10)'));
  const count = (n) => `${n} ${n === 1 ? 'device has' : 'devices have'}`;
  if (!unknown.length && !unnumbered.length) return null;
  return (
    <SectionMessage appearance="warning" title="Some devices cannot be matched well">
      <Stack space="space.100">
        {unknown.length > 0 && <Text>{`${count(unknown.length)} no manufacturer, or no model, catalog number or UDI. They will not be checked: ${unknown.slice(0, 5).map((d) => d.assetTag).join(', ')}${unknown.length > 5 ? '…' : ''}`}</Text>}
        {unnumbered.length > 0 && <Text>{`${count(unnumbered.length)} no serial or lot number. Most of their matches will need review.`}</Text>}
      </Stack>
    </SectionMessage>
  );
}

function ImportDialog({ onClose, onDone, replaces }) {
  const [file, setFile] = useState(null);
  const [parsed, setParsed] = useState(null);
  const [busy, run] = useAction();
  const choose = (files) => {
    const next = files[0] ?? null;
    setFile(next);
    if (!next) return setParsed(null);
    try {
      setParsed(parseInventory(decodeFile(next.data)));
    } catch (problem) {
      setParsed({ devices: [], errors: [problem.message] });
    }
  };
  const save = async () => {
    if (await run('import', () => upload(parsed.devices, false))) await onDone();
  };
  return (
    <Modal onClose={onClose}>
      <ModalHeader><ModalTitle>Import equipment</ModalTitle></ModalHeader>
      <ModalBody>
        <Stack space="space.200">
          <Text>Export your equipment list as a CSV file with a header row.</Text>
          <List type="unordered">
            <ListItem><Strong>Required:</Strong> Asset tag, Manufacturer, and one of Model, Catalog number or UDI</ListItem>
            <ListItem><Strong>Recommended:</Strong> Serial number, Lot number, Name, Location</ListItem>
          </List>
          <FilePicker label="Equipment file" description="CSV, up to 10,000 devices" onChange={choose} />
          {file && parsed?.errors.length === 0 && (
            <SectionMessage appearance={replaces ? 'warning' : 'success'}>
              <Text>{`${file.name}: ${parsed.devices.length} devices ready.${replaces ? ` This replaces the current list of ${replaces}.` : ''}`}</Text>
            </SectionMessage>
          )}
          {parsed && <ImportWarnings devices={parsed.devices} />}
          {parsed?.errors.length > 0 && (
            <SectionMessage appearance="error" title="Fix these and choose the file again">
              <List type="unordered">{parsed.errors.slice(0, 8).map((e) => <ListItem key={e}>{e}</ListItem>)}</List>
              {parsed.errors.length > 8 && <Text>{`And ${parsed.errors.length - 8} more.`}</Text>}
            </SectionMessage>
          )}
        </Stack>
      </ModalBody>
      <ModalFooter>
        <Button appearance="subtle" onClick={onClose}>Cancel</Button>
        <LoadingButton appearance="primary" isDisabled={!parsed?.devices.length} isLoading={busy === 'import'} onClick={save}>Import and check</LoadingButton>
      </ModalFooter>
    </Modal>
  );
}

function Equipment({ inventory, canAdmin, onImport }) {
  const [devices, setDevices] = useState(null);
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    setDevices(null);
    call('inventory').then(setDevices).catch((problem) => setError(problem.message));
  }, [inventory.version]);
  if (error) return <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>;
  if (!devices) return <Spinner label="Loading equipment" />;

  const wanted = search.trim().toLowerCase();
  const shown = wanted ? devices.filter((d) => Object.values(d).some((v) => v.toLowerCase().includes(wanted))) : devices;
  const columns = [['assetTag', 'Asset tag'], ['name', 'Name'], ['manufacturer', 'Manufacturer'], ['model', 'Model'], ['serial', 'Serial or lot'], ['location', 'Location']];
  const valueOf = (device, key) => (key === 'serial' ? device.serial || device.lot : key === 'model' ? device.model || device.catalog : device[key]);
  return (
    <Stack space="space.200">
      <Inline spread="space-between" alignBlock="end">
        <Stack space="space.050">
          <Label labelFor="search">{`Search ${devices.length} devices`}</Label>
          <Textfield id="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Asset tag, model, serial, location" />
        </Stack>
        {canAdmin && <Button onClick={onImport}>Replace list</Button>}
      </Inline>
      <DynamicTable
        label="Equipment"
        head={{ cells: columns.map(([key, content]) => ({ key, content, isSortable: true })) }}
        rows={shown.map((d) => ({ key: d.assetTag, cells: columns.map(([key]) => ({ key: sortKey(key, valueOf(d, key)), content: <Text>{valueOf(d, key)}</Text> })) }))}
        rowsPerPage={25}
        emptyView={<Text>No devices match that search.</Text>}
      />
    </Stack>
  );
}

// --- Check one device

const CHECK_FIELDS = [['manufacturer', 'Manufacturer (required)'], ['model', 'Model'], ['serial', 'Serial number'], ['lot', 'Lot number'], ['udi', 'UDI']];

function CheckDevice() {
  const [device, setDevice] = useState({ manufacturer: '', model: '', serial: '', lot: '', udi: '' });
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);
  const check = async () => {
    setChecking(true);
    setError('');
    setResult(null);
    try {
      setResult(await call('check', { device }));
    } catch (problem) {
      setError(problem.message);
    }
    setChecking(false);
  };
  return (
    <Stack space="space.300">
      <Text>Compare one device with live FDA data, for example before accepting a loan or a purchase. Nothing is saved.</Text>
      <Inline space="space.200" shouldWrap>
        {CHECK_FIELDS.map(([key, label]) => (
          <Stack key={key} space="space.050">
            <Label labelFor={`check-${key}`}>{label}</Label>
            <Textfield id={`check-${key}`} value={device[key]} onChange={(e) => { const { value } = e.target; setDevice((now) => ({ ...now, [key]: value })); }} />
          </Stack>
        ))}
      </Inline>
      <Inline><LoadingButton appearance="primary" isLoading={checking} onClick={check}>Check device</LoadingButton></Inline>
      {error && <ErrorMessage>{error}</ErrorMessage>}
      {result && (
        <Stack space="space.200">
          {result.incomplete && (
            <SectionMessage appearance="warning"><Text>Too many recalls mention these numbers to read them all. Add a serial number or UDI to narrow the search.</Text></SectionMessage>
          )}
          {!result.matches.length && (
            <SectionMessage appearance="information" title="No match found">
              <Text>No open FDA recall matched these details. This is not proof that the device is safe. Check the spelling, and ask the manufacturer if in doubt.</Text>
            </SectionMessage>
          )}
          {result.matches.map((m) => (
            <Box key={m.recall} xcss={card}>
              <Stack space="space.100">
                <Inline space="space.100" alignBlock="center" shouldWrap>
                  <Verdict value={m.verdict} />
                  <RecallClass value={m.classification} />
                  <Text weight="semibold">{`${m.recall}, ${m.firm}`}</Text>
                </Inline>
                <Text>{m.why}</Text>
                <Text size="small" color="color.text.subtle">{`“${m.evidence}”`}</Text>
                <Text>{m.reason}</Text>
              </Stack>
            </Box>
          ))}
        </Stack>
      )}
    </Stack>
  );
}

// --- Settings

const AUTO = [
  { value: 'class1', label: 'When a Class I recall affects a device' },
  { value: 'all', label: 'When any recall affects a device' },
  { value: 'off', label: 'Never. People open them' },
];
const DUE = [1, 3, 7, 14, 30].map((days) => ({ value: days, label: days === 1 ? '1 day' : `${days} days` }));

function Settings({ settings, sample, onChanged }) {
  const [auto, setAuto] = useState(AUTO.find((o) => o.value === settings.autoIssues) ?? AUTO[0]);
  const [due, setDue] = useState(DUE.find((o) => o.value === settings.dueDays) ?? DUE[2]);
  const [owner, setOwner] = useState(settings.owner?.accountId ?? null);
  const [confirming, setConfirming] = useState(false);
  const [busy, run] = useAction();
  const save = () =>
    run('save', async () => {
      await call('saveSettings', { autoIssues: auto.value, dueDays: due.value, owner });
      notify('Settings saved');
      await onChanged();
    });
  const remove = async () => {
    if (!(await run('delete', () => call('deleteData')))) return;
    setConfirming(false);
    await onChanged();
  };
  return (
    <Stack space="space.400">
      <Stack space="space.200">
        <Heading size="small">Work items</Heading>
        {sample && !settings.chosen && <Text>With the sample hospital, work items are opened automatically only after you save these settings.</Text>}
        <Stack space="space.050">
          <Label labelFor="auto">Open a work item automatically</Label>
          <Select inputId="auto" options={AUTO} value={auto} onChange={setAuto} />
        </Stack>
        <UserPicker label="Assign new work items to" name="owner" placeholder="Nobody" defaultValue={owner ?? undefined} onChange={(user) => setOwner(user?.id ?? null)} />
        <Stack space="space.050">
          <Label labelFor="due">Due after</Label>
          <Select inputId="due" options={DUE} value={due} onChange={setDue} />
        </Stack>
        <Text color="color.text.subtle">Runs after each check. Jira tells the person the work item is assigned to. Class I work items get the highest priority the project offers, and other classes get the middle one.</Text>
        <Inline><LoadingButton appearance="primary" isLoading={busy === 'save'} onClick={save}>Save settings</LoadingButton></Inline>
      </Stack>
      <Stack space="space.100" alignInline="start">
        <Heading size="small">Delete data</Heading>
        <Text>Removes the equipment list, matches, recorded outcomes and history for this project. Jira work items are kept.</Text>
        <Button appearance="danger" onClick={() => setConfirming(true)}>Delete RecallRadius data</Button>
      </Stack>
      <ModalTransition>
        {confirming && (
          <Modal onClose={() => setConfirming(false)}>
            <ModalHeader><ModalTitle>Delete all RecallRadius data?</ModalTitle></ModalHeader>
            <ModalBody><Text>The equipment list and every recorded outcome in this project will be deleted. This cannot be undone.</Text></ModalBody>
            <ModalFooter>
              <Button appearance="subtle" onClick={() => setConfirming(false)}>Cancel</Button>
              <LoadingButton appearance="danger" isLoading={busy === 'delete'} onClick={remove}>Delete data</LoadingButton>
            </ModalFooter>
          </Modal>
        )}
      </ModalTransition>
    </Stack>
  );
}

// --- Page

function SyncStatus({ sync, inventory }) {
  if (sync.busy) {
    return (
      <SectionMessage appearance="information" title="Checking your equipment against FDA recalls">
        <Text>This reads a year of recalls, plus older ones for your models. It usually takes a minute or two. You can leave this page.</Text>
      </SectionMessage>
    );
  }
  if (sync.status === 'done') {
    return (
      <Stack space="space.100">
        <Text color="color.text.subtle">{`Last checked ${new Date(sync.finishedAt).toLocaleString()}: ${sync.devices} devices against ${sync.checked} FDA records.`}</Text>
        {sync.unidentified > 0 && (
          <SectionMessage appearance="warning" title="Some devices were not checked">
            <Text>{`${sync.unidentified} of ${sync.devices} devices have no manufacturer, or no model, catalog number or UDI. Add these to your file and import it again.`}</Text>
          </SectionMessage>
        )}
        {sync.cutShort.length > 0 && (
          <SectionMessage appearance="warning" title="Some older recalls were not read">
            <Text>{`There were too many older records to read for these numbers: ${sync.cutShort.join(', ')}${sync.cutShortTotal > sync.cutShort.length ? ` and ${sync.cutShortTotal - sync.cutShort.length} more` : ''}. Recalls from the last year were checked. Look up older ones on the FDA site.`}</Text>
          </SectionMessage>
        )}
      </Stack>
    );
  }
  if (!inventory) return null;
  return (
    <SectionMessage appearance="error" title="The last recall check did not finish">
      <Text>{sync.error ?? 'It stopped without an answer.'} Results below may be out of date. Run the check again.</Text>
    </SectionMessage>
  );
}

function Dashboard() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [event, setEvent] = useState(null);
  const [importing, setImporting] = useState(false);
  const [busy, run] = useAction();

  const load = useCallback(() => call('dashboard').then((next) => { setData(next); setError(''); }), []);
  useEffect(() => {
    load().catch((problem) => setError(problem.message));
  }, [load]);
  const checking = data?.sync.busy;
  useEffect(() => {
    if (!checking) return undefined;
    const timer = setInterval(() => load().catch(() => {}), POLL_MS);
    return () => clearInterval(timer);
  }, [checking, load]);

  if (!data) {
    if (!error) return <Spinner label="Loading RecallRadius" />;
    return <SectionMessage appearance="error" title="RecallRadius could not load"><Text>{error}</Text></SectionMessage>;
  }

  const { inventory, sync, cases, devices, settings, canWork, canAdmin } = data;
  const imported = async () => {
    setImporting(false);
    setEvent(null);
    await load();
  };
  const loadSample = async () => {
    const worked = await run('sample', async () => {
      const { devices, errors } = parseInventory(SAMPLE_CSV);
      if (errors.length) throw new Error(errors[0]);
      await upload(devices, true);
    });
    if (worked) await imported();
  };
  const dialog = <ModalTransition>{importing && <ImportDialog replaces={inventory?.count} onClose={() => setImporting(false)} onDone={imported} />}</ModalTransition>;

  if (!inventory) {
    return (
      <Box xcss={page}>
        <EmptyState
          header="Find out which of your devices are recalled"
          description={
            canAdmin
              ? 'Import your equipment list. RecallRadius compares every serial number with FDA recalls, shows the wording behind each match, and tracks each device until it is dealt with.'
              : 'A project administrator needs to import the equipment list first.'
          }
          primaryAction={canAdmin && <Button appearance="primary" onClick={() => setImporting(true)}>Import equipment</Button>}
          secondaryAction={canAdmin && <LoadingButton isLoading={busy === 'sample'} onClick={loadSample}>Try a sample hospital</LoadingButton>}
        />
        {dialog}
      </Box>
    );
  }

  const recalls = event ? (
    <RecallDetail key={event} event={event} canWork={canWork} onBack={() => setEvent(null)} onChanged={load} />
  ) : cases.length ? (
    <RecallList cases={cases} devices={devices} onOpen={setEvent} />
  ) : sync.status === 'done' && !sync.busy ? (
    <EmptyState header="No recalls matched your equipment" description="Nothing in the FDA data matched. This is not proof that every device is safe. RecallRadius checks again every day." />
  ) : (
    <Text>{sync.busy ? 'Recalls that match your equipment appear here when the check finishes.' : 'There are no results yet.'}</Text>
  );

  return (
    <Box xcss={page}>
      <Stack space="space.200">
        <Inline spread="space-between" alignBlock="center">
          <Heading size="large">Equipment recalls</Heading>
          {canWork && (
            <LoadingButton isLoading={busy === 'scan'} isDisabled={checking} onClick={async () => { if (await run('scan', () => call('scan'))) await load(); }}>
              Check now
            </LoadingButton>
          )}
        </Inline>
        {inventory.sample && (
          <SectionMessage appearance="information" title="Sample hospital">
            <Text>These devices are made up, but the recalls are live FDA records. Replace the list with your own equipment under Equipment.</Text>
          </SectionMessage>
        )}
        <SyncStatus sync={sync} inventory={inventory} />
        <Tabs id="recallradius">
          <TabList><Tab>Recalls</Tab><Tab>Equipment</Tab><Tab>Check a device</Tab>{canAdmin && <Tab>Settings</Tab>}</TabList>
          <TabPanel><Box xcss={page}>{recalls}</Box></TabPanel>
          <TabPanel><Box xcss={page}><Equipment inventory={inventory} canAdmin={canAdmin} onImport={() => setImporting(true)} /></Box></TabPanel>
          <TabPanel><Box xcss={page}><CheckDevice /></Box></TabPanel>
          {canAdmin && <TabPanel><Box xcss={page}><Settings settings={settings} sample={inventory.sample} onChanged={imported} /></Box></TabPanel>}
        </Tabs>
        <Text size="small" color="color.text.subtlest">
          RecallRadius supports staff checks and does not replace them. FDA data can be late or incomplete. Confirm every match with the manufacturer’s notice.
        </Text>
      </Stack>
      {dialog}
    </Box>
  );
}

ForgeReconciler.render(<React.StrictMode><Dashboard /></React.StrictMode>);

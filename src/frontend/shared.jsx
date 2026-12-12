// Pieces used by both the dashboard and the issue panel.
import { invoke } from '@forge/bridge';
import {
  Box, Button, ButtonGroup, Checkbox, DynamicTable, ErrorMessage, HelperMessage, Inline, Label, LoadingButton, Lozenge, Modal,
  ModalBody, ModalFooter, ModalHeader, ModalTitle, ModalTransition, ProgressBar, Select, Stack, Text, TextArea,
} from '@forge/react';
import React, { useState } from 'react';
import { MAX_PER_REQUEST, OUTCOMES } from '../progress.js';

export async function call(name, payload) {
  const result = await invoke(name, payload);
  if (!result.ok) throw new Error(result.error);
  return result.data;
}

/** Table cells are sorted by their key, which must also be unique within the row. */
export const sortKey = (column, value) => `${column}:${typeof value === 'number' ? String(value).padStart(6, '0') : value.toLowerCase()}`;

const VERDICTS = {
  affected: { label: 'Affected', appearance: 'removed' },
  review: { label: 'Needs review', appearance: 'moved' },
  not_listed: { label: 'Not in the list', appearance: 'default' },
};
export const Verdict = ({ value }) => <Lozenge appearance={VERDICTS[value].appearance}>{VERDICTS[value].label}</Lozenge>;

const CLASS_APPEARANCE = { 'Class I': 'removed', 'Class II': 'moved', 'Class III': 'inprogress' };
export const RecallClass = ({ value }) =>
  value ? <Lozenge isBold={value === 'Class I'} appearance={CLASS_APPEARANCE[value]}>{value}</Lozenge> : <Text color="color.text.subtlest">Not rated</Text>;

export const formatDate = (value) =>
  value ? new Date(value).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', ...(value.length === 10 ? { timeZone: 'UTC' } : {}) }) : '';

export const Progress = ({ progress }) => (
  <Stack space="space.050">
    <Text>{`${progress.resolved} of ${progress.total} devices dealt with`}</Text>
    <ProgressBar
      ariaLabel="Devices dealt with"
      value={progress.total ? progress.resolved / progress.total : 1}
      appearance={progress.outstanding ? 'default' : 'success'}
    />
  </Stack>
);

const OPTIONS = Object.entries(OUTCOMES).map(([value, { label }]) => ({ value, label }));

export function OutcomeDialog({ event, devices, onClose, onSaved }) {
  const [choice, setChoice] = useState(null);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const needsNote = choice ? OUTCOMES[choice.value].final : false;

  const save = async () => {
    if (!choice) return setError('Choose an outcome.');
    if (needsNote && !note.trim()) return setError('Add a note saying how this was confirmed.');
    setSaving(true);
    setError('');
    try {
      for (let i = 0; i < devices.length; i += MAX_PER_REQUEST) {
        await call('record', { event, assetTags: devices.slice(i, i + MAX_PER_REQUEST), outcome: choice.value, note });
      }
      await onSaved();
    } catch (problem) {
      setError(problem.message);
      setSaving(false);
    }
  };

  return (
    <Modal onClose={onClose}>
      <ModalHeader>
        <ModalTitle>{devices.length === 1 ? `Record outcome for ${devices[0]}` : `Record outcome for ${devices.length} devices`}</ModalTitle>
      </ModalHeader>
      <ModalBody>
        <Stack space="space.200">
          <Stack space="space.050">
            <Label labelFor="outcome">What was done?</Label>
            <Select inputId="outcome" options={OPTIONS} value={choice} onChange={setChoice} placeholder="Choose an outcome" />
          </Stack>
          <Stack space="space.050">
            <Label labelFor="note">{needsNote ? 'How was it confirmed? (required)' : 'Note'}</Label>
            <TextArea id="note" value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} placeholder="Work order 48213, firmware updated and tested" />
            <HelperMessage>Your name and the time are saved with this note.</HelperMessage>
          </Stack>
          {error && <ErrorMessage>{error}</ErrorMessage>}
        </Stack>
      </ModalBody>
      <ModalFooter>
        <Button appearance="subtle" onClick={onClose}>Cancel</Button>
        <LoadingButton appearance="primary" isLoading={saving} onClick={save}>Save outcome</LoadingButton>
      </ModalFooter>
    </Modal>
  );
}

const Outcome = ({ unit }) => {
  if (unit.verdict === 'not_listed') return <Text color="color.text.subtlest">None needed</Text>;
  if (!unit.outcome) return <Text>Outstanding</Text>;
  const { outcome, note, by, at } = unit.outcome;
  return (
    <Stack space="space.050">
      <Lozenge appearance={unit.resolved ? 'success' : 'inprogress'}>{OUTCOMES[outcome].label}</Lozenge>
      {!unit.resolved && OUTCOMES[outcome].final && <Text size="small">Now named by the FDA. Check again.</Text>}
      {note && <Text size="small">{note}</Text>}
      <Text size="small" color="color.text.subtlest">{`${by}, ${formatDate(at)}`}</Text>
    </Stack>
  );
};

const FILTERS = [
  { value: 'outstanding', label: 'Outstanding', keep: (u) => !u.resolved },
  { value: 'done', label: 'Dealt with', keep: (u) => u.resolved && u.verdict !== 'not_listed' },
  { value: 'not_listed', label: 'Not in the list', keep: (u) => u.verdict === 'not_listed' },
];

/** The devices of one recall, with bulk outcome recording. `compact` fits the narrow issue panel. */
export function DeviceTable({ event, units, canWork, compact, onSaved }) {
  const [chosen, setChosen] = useState(null);
  // Until someone picks a filter, move on to the finished devices once nothing is outstanding.
  const filter = chosen ?? (units.some((u) => !u.resolved) ? 'outstanding' : 'done');
  const [picked, setPicked] = useState([]);
  const [dialog, setDialog] = useState(null);

  const shown = units.filter(FILTERS.find((f) => f.value === filter).keep);
  const selectable = canWork && filter !== 'not_listed';
  const allPicked = shown.length > 0 && picked.length === shown.length;
  const toggle = (tag) => setPicked((now) => (now.includes(tag) ? now.filter((t) => t !== tag) : [...now, tag]));

  const head = {
    cells: [
      ...(selectable
        ? [{ key: 'pick', width: compact ? 12 : 5, content: <Checkbox aria-label="Select all devices" label="" isChecked={allPicked} onChange={() => setPicked(allPicked ? [] : shown.map((u) => u.assetTag))} /> }]
        : []),
      { key: 'device', content: 'Device', isSortable: !compact, width: compact ? 50 : 22 },
      ...(compact ? [] : [{ key: 'location', content: 'Location', isSortable: true, width: 13 }, { key: 'why', content: 'Why it matched', width: 38 }]),
      { key: 'outcome', content: 'Outcome', width: compact ? 38 : 22 },
    ],
  };
  const rows = shown.map((unit) => ({
    key: unit.assetTag,
    cells: [
      ...(selectable
        ? [{ key: 'pick', content: <Checkbox aria-label={`Select ${unit.assetTag}`} label="" isChecked={picked.includes(unit.assetTag)} onChange={() => toggle(unit.assetTag)} /> }]
        : []),
      {
        key: sortKey('device', unit.assetTag),
        content: (
          <Stack space="space.050">
            <Inline space="space.100" shouldWrap>
              <Text weight="semibold">{unit.assetTag}</Text>
              <Verdict value={unit.verdict} />
            </Inline>
            <Text size="small">{[unit.name, unit.model].filter(Boolean).join(', ')}</Text>
            <Text size="small" color="color.text.subtle">{unit.serial ? `Serial ${unit.serial}` : unit.lot ? `Lot ${unit.lot}` : 'No serial number on file'}</Text>
            {compact && unit.location && <Text size="small">{unit.location}</Text>}
          </Stack>
        ),
      },
      ...(compact
        ? []
        : [
            { key: sortKey('location', unit.location), content: <Text>{unit.location || 'Unknown'}</Text> },
            {
              key: 'why',
              content: (
                <Stack space="space.050">
                  <Text>{unit.why}</Text>
                  <Text size="small" color="color.text.subtle">{`${unit.recall}: “${unit.evidence}”`}</Text>
                </Stack>
              ),
            },
          ]),
      { key: 'outcome', content: <Outcome unit={unit} /> },
    ],
  }));

  // A button group never wraps, and the issue panel is too narrow for three buttons in a row.
  const filters = FILTERS.map((f) => (
    <Button key={f.value} spacing={compact ? 'compact' : 'default'} isSelected={filter === f.value} onClick={() => { setChosen(f.value); setPicked([]); }}>
      {`${f.label} (${units.filter(f.keep).length})`}
    </Button>
  ));

  return (
    <Stack space="space.150">
      <Inline space="space.100" shouldWrap alignBlock="center" spread="space-between">
        {compact ? <Inline space="space.050" rowSpace="space.050" shouldWrap>{filters}</Inline> : <ButtonGroup label="Filter devices">{filters}</ButtonGroup>}
        {selectable && (
          <Button appearance="primary" spacing={compact ? 'compact' : 'default'} isDisabled={!picked.length} onClick={() => setDialog(picked)}>
            {picked.length ? `Record outcome (${picked.length})` : 'Record outcome'}
          </Button>
        )}
      </Inline>
      <DynamicTable
        key={filter}
        label="Devices in this recall"
        head={head}
        rows={rows}
        rowsPerPage={compact ? 10 : 20}
        emptyView={<Box padding="space.200"><Text>{filter === 'outstanding' ? 'Every device has been dealt with.' : 'No devices here.'}</Text></Box>}
      />
      <ModalTransition>
        {dialog && (
          <OutcomeDialog
            event={event}
            devices={dialog}
            onClose={() => setDialog(null)}
            onSaved={async () => { await onSaved(); setDialog(null); setPicked([]); }}
          />
        )}
      </ModalTransition>
    </Stack>
  );
}

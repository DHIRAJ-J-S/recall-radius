import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collect, indexInventory, titleOf, toCase } from '../src/scan.js';

const device = { assetTag: 'A1', name: 'Infusion pump', manufacturer: 'Acme Medical', model: 'AP-5000', serial: 'SN100999' };
const record = (number, product, code) => ({
  res_event_number: '900', product_res_number: number, recalling_firm: 'Acme Medical Inc', product_description: product, code_info: code,
});
const run = (records) => {
  const events = new Map();
  collect(records, indexInventory([device]), events);
  return toCase(events.get('900'), 'Class II');
};

test('a record for the exact model decides over a sibling product, in either order', () => {
  const exact = record('Z-1', 'Acme infusion pump AP-5000', 'Serial Numbers: SN100200, SN100201');
  const sibling = record('Z-2', 'Acme infusion pump AP-9000', 'Serial Numbers: SN300200');
  for (const records of [[exact, sibling], [sibling, exact]]) {
    const { found, units } = run(records);
    assert.equal(units[0].verdict, 'not_listed');
    assert.equal(units[0].recall, 'Z-1');
    assert.equal('nameOnly' in units[0], false);
    assert.deepEqual(found.required, {});
  }
});

test('terminated recalls are skipped unless the case is already known', () => {
  const events = new Map();
  collect([{ ...record('Z-1', 'Acme AP-5000', 'SN100999'), recall_status: 'Terminated' }], indexInventory([device]), events);
  assert.equal(events.size, 0);
  collect([{ ...record('Z-1', 'Acme AP-5000', 'SN100999'), recall_status: 'Terminated' }], indexInventory([device]), events, { finished: true });
  assert.equal(events.get('900').ended, true);
});

test('titles drop form headings and catalogue numbers', () => {
  assert.equal(titleOf('Brand Name: Plum Duo; Model 1'), 'Plum Duo');
  assert.equal(titleOf('LIFEPAK 35 REF (Catalog Number): 70335'), 'LIFEPAK 35');
});

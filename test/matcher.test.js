import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchDevice, normalizeId, parseUdi, prepareRecall } from '../src/matcher.js';

// Wording below is taken from real FDA recall records, shortened.
const recall = (recalling_firm, product_description, code_info) => prepareRecall({ recalling_firm, product_description, code_info });
const device = (fields) => ({ name: '', manufacturer: '', model: '', catalog: '', serial: '', lot: '', udi: '', ...fields });
const verdict = (prepared, fields) => matchDevice(prepared, device(fields))?.verdict ?? null;

const plumDuo = recall(
  'ICU Medical, Inc.',
  'ICU Medical Plum Duo Infusion Pump, v1.2.3: 1) Item Number 400020401 and 2) Item Number 400020403; infusion pump',
  '1) UDI/DI +M335400021, Serial Numbers: 50003704, 50003710, 50004046, 50004072'
);
const pump = { manufacturer: 'ICU Medical', model: 'Plum Duo', catalog: '400020401' };

test('a listed serial number is affected and quotes the recall', () => {
  const result = matchDevice(plumDuo, device({ ...pump, serial: '50003710' }));
  assert.equal(result.verdict, 'affected');
  assert.match(result.evidence, /50003710/);
});

test('a same-format serial number outside the list is not listed', () => {
  assert.equal(verdict(plumDuo, { ...pump, serial: '50009999' }), 'not_listed');
});

test('a missing or differently formatted serial number needs review', () => {
  assert.equal(verdict(plumDuo, pump), 'review');
  assert.equal(verdict(plumDuo, { ...pump, serial: 'PD-77' }), 'review');
});

test('other manufacturers and other products do not match', () => {
  assert.equal(verdict(plumDuo, { manufacturer: 'Baxter', model: 'Spectrum IQ', serial: '50003710' }), null);
  assert.equal(verdict(plumDuo, { manufacturer: 'ICU Medical', model: 'CADD-Solis', serial: '123456' }), null);
});

test('a listed serial number under an unexpected model is sent to a person', () => {
  assert.equal(verdict(plumDuo, { manufacturer: 'ICU Medical', model: 'Plum 360', serial: '50003710' }), 'review');
});

test('"all serial numbers" covers every unit, in each way firms write it', () => {
  for (const code of [
    'All Serial Numbers: UDI: 00855573007792, 00855573007006',
    'UDI-DI: 04953170356322. Serial Numbers: All.',
    'UDI-DI: 4037691562445; ***All serial numbers affected***',
    'All Model No.; All UDI; All Serial No.',
  ]) {
    const vent = recall('Ventec Life Systems, Inc.', 'VOCSN+Pro, Model Number:PRT-00490-001', code);
    assert.equal(verdict(vent, { manufacturer: 'Ventec', model: 'PRT-00490-001', serial: 'X1234' }), 'affected', code);
  }
});

test('"all" with a condition, or followed by a list, is not treated as every unit', () => {
  for (const code of [
    'Serial Numbers: all serial numbers manufactured though 11/05/2025',
    'All Lots: 2021110101',
    'Lot Number: All unexpired',
  ]) {
    const feeder = recall('Vesco Medical Llc', 'Vesco Q Enteral Feeding Pump, Model Number VED-701', code);
    assert.equal(verdict(feeder, { manufacturer: 'Vesco', model: 'VED-701', serial: 'V12345' }), 'review', code);
  }
});

test('ranges include both ends and nothing outside them', () => {
  const ranged = recall('Acme Corp', 'Monitor Model M-200', 'Serial numbers TDNM1-240628 through TDNM1-260617');
  const serial = (s) => verdict(ranged, { manufacturer: 'Acme', model: 'M-200', serial: s });
  assert.equal(serial('TDNM1-240628'), 'affected');
  assert.equal(serial('TDNM1-250000'), 'affected');
  assert.equal(serial('TDNM1-260617'), 'affected');
  assert.equal(serial('TDNM1-260618'), 'not_listed');
  assert.equal(serial('ZZ-250000'), 'review');
});

test('catalogue numbers and dates are not mistaken for ranges', () => {
  assert.deepEqual(recall('A', 'B', 'Lots: 0052-3046, 2023-09-18 to 2023-11-08').ranges, []);
  assert.deepEqual(recall('A', 'B', 'Serial 131-2-00580 through 262-3-20277').ranges, []);
});

test('limits written in words or symbols need review', () => {
  for (const code of ['Serial number < 22241890149', 'Serial numbers 22241890149 and above', 'Serial numbers 22241890149. See attachment']) {
    const astral = recall('ResMed Ltd.', 'Resmed Astral 100/150 ventilator', code);
    assert.equal(verdict(astral, { manufacturer: 'ResMed', model: 'Astral 100', serial: '22241890555' }), 'review', code);
  }
});

test('a near miss in a lot number needs review', () => {
  const putty = recall('IsoTis OrthoBiologics, Inc.', 'Accell Connexus Putty 1cc REF: 02-3000-010', 'Lot Code: 1037100, 1013004-2');
  const lot = (l) => verdict(putty, { manufacturer: 'IsoTis', model: '02-3000-010', lot: l });
  assert.equal(lot('1037100'), 'affected');
  assert.equal(lot('1013004'), 'review');
  assert.equal(lot('1099999'), 'not_listed');
});

test('a recall with no unit numbers needs review', () => {
  const zenition = recall('PHILIPS MEDICAL SYSTEMS', 'Zenition 70 Model 718133', 'UDI: 00884838094932, 00884838091535.');
  assert.equal(verdict(zenition, { manufacturer: 'Philips', model: '718133', serial: '1234' }), 'review');
});

test('a scanned UDI identifies the product and the unit', () => {
  const atlan = recall(
    'Draeger, Inc.', 'Atlan A350. anesthesia workstation',
    'Model Number: 8211500. UDI-DI Number: 04048675556176.Serial Numbers: ASSL-0347, ASSL-0348'
  );
  assert.equal(verdict(atlan, { manufacturer: 'Dräger', udi: '(01)04048675556176(21)ASSL-0348' }), 'affected');
  assert.deepEqual(parseUdi('(01)04048675556176(10)L9(21)S1'), { di: '04048675556176', serial: 'S1', lot: 'L9' });
  assert.equal(normalizeId('00821925005648'), normalizeId('821925005648'));
});

test('an FDA "Lot Code:" heading above a serial list does not block ruling a unit out', () => {
  const flex = recall('Medtronic MiniMed, Inc.', 'MiniMed Flex Insulin Pump Model MMT-8062', 'Lot Code: Serial numbers: FB00015839, FB00016511');
  assert.equal(verdict(flex, { manufacturer: 'Medtronic', model: 'MMT-8062', serial: 'FB00099999' }), 'not_listed');
});

test('a spaced model name matches however the inventory spaces it', () => {
  const monitor = recall('Philips North America Llc', 'IntelliVue MX 450 patient monitor', 'Serial Numbers: DE12345678');
  assert.equal(verdict(monitor, { manufacturer: 'Philips', model: 'MX450', serial: 'DE12345678' }), 'affected');
  assert.equal(verdict(monitor, { manufacturer: 'Philips', model: 'MX 450', serial: 'DE12345678' }), 'affected');
});

test('reads scans without brackets, HIBC labels and scanner prefixes', () => {
  const product = { di: '00811505030320', serial: '', lot: '' };
  assert.deepEqual(parseUdi('010081150503032021IVX-20417'), { ...product, serial: 'IVX-20417' });
  assert.deepEqual(parseUdi(']d201008115050303201728123110AB1\x1d21S9'), { ...product, serial: 'S9', lot: 'AB1' });
  assert.deepEqual(parseUdi('+M335400021/$$3231231A99'), { di: '+M335400021', serial: '', lot: '' });
});

test('a scan whose separator was lost is not guessed at', () => {
  assert.deepEqual(parseUdi('01008115050303201728123110AB2199'), { di: '00811505030320', serial: '', lot: '' });
});

test('a recall for one software version asks a person to check the version', () => {
  const trilogy = recall('Philips Respironics, Inc.', 'Trilogy Evo, Software Version 1.05.15.00. Ventilator', 'All serial numbers');
  const result = matchDevice(trilogy, device({ manufacturer: 'Philips Respironics', model: 'Trilogy Evo', serial: 'H3001772' }));
  assert.equal(result.verdict, 'review');
  assert.match(result.evidence, /1\.05\.15\.00/);
});

test('a number inside a range that is hard to read is never ruled out', () => {
  for (const [code, serial] of [
    ['99001 - 100500', '99500'],
    ['12345-12999, 14001', '12500'],
    ['AB1001-AB1999, AB2500', 'AB1500'],
    ['A1000 - 2000', 'A1500'],
  ]) {
    const feeder = recall('Vesco Medical Llc', 'Vesco Q Enteral Feeding Pump, Model Number VED-701', `Serial Numbers: ${code}`);
    const result = verdict(feeder, { manufacturer: 'Vesco', model: 'VED-701', serial });
    assert.ok(['affected', 'review'].includes(result), `${code} with ${serial} gave ${result}`);
  }
});

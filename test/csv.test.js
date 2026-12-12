import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeFile, isIdentifiable, parseDelimited, parseInventory } from '../src/csv.js';
import { SAMPLE_CSV } from '../src/sample.js';

test('reads quoted cells, doubled quotes, line breaks and a byte order mark', () => {
  assert.deepEqual(parseDelimited('\uFEFFa,b\r\n"x, y","say ""hi""\nthere"\r\n'), [['a', 'b'], ['x, y', 'say "hi"\nthere']]);
});

test('accepts common column names and semicolon files', () => {
  const { devices, errors } = parseInventory('Asset ID;Mfr;Model No.;Serial_Number\nA1;Baxter;Spectrum;123');
  assert.deepEqual(errors, []);
  assert.equal(devices[0].assetTag, 'A1');
  assert.equal(devices[0].manufacturer, 'Baxter');
  assert.equal(devices[0].model, 'Spectrum');
  assert.equal(devices[0].serial, '123');
});

test('rejects missing columns, repeated tags and rounded numbers', () => {
  assert.match(parseInventory('name,model\nx,y').errors.join(), /Asset tag/);
  const rows = 'asset tag,manufacturer,model,serial\n';
  assert.match(parseInventory(`${rows}A1,B,M,1\nA1,B,M,2`).errors.join(), /already used on row 2/);
  assert.match(parseInventory(`${rows}A1,B,M,2.22419E+10`).errors.join(), /rounded by a spreadsheet/);
  assert.deepEqual(parseInventory(`${rows}A1,B,M,1\n,B,M,2`).devices, []);
});

test('reports an unclosed quote instead of swallowing the rest of the file', () => {
  assert.match(parseInventory('asset tag,manufacturer,model\nA1,"B,M').errors.join(), /never closed/);
});

test('decodes picker files in each form they can arrive', () => {
  const text = 'asset tag,manufacturer,model\nA1,Dräger,X';
  const encoded = Buffer.from(text).toString('base64');
  assert.equal(decodeFile(encoded), text);
  assert.equal(decodeFile(`data:text/csv;base64,${encoded}`), text);
  assert.equal(decodeFile(text), text);
});

test('the sample hospital is a valid import', () => {
  const { devices, errors } = parseInventory(SAMPLE_CSV);
  assert.deepEqual(errors, []);
  assert.equal(devices.length, 16);
});

test('reads older Excel files and refuses workbooks', () => {
  const encode = (text, encoding) => Buffer.from(text, encoding).toString('base64');
  assert.equal(decodeFile(encode('asset tag\nDräger', 'latin1')), 'asset tag\nDräger');
  assert.equal(decodeFile(encode('﻿asset tag', 'utf16le')), 'asset tag');
  assert.throws(() => decodeFile(encode('PK\x03\x04rest', 'latin1')), /Excel workbook/);
});

test('knows which devices say too little to be matched', () => {
  const blank = { udi: '', manufacturer: '', model: '', catalog: '' };
  assert.equal(isIdentifiable(blank), false);
  assert.equal(isIdentifiable({ ...blank, manufacturer: 'Baxter' }), false);
  assert.equal(isIdentifiable({ ...blank, manufacturer: 'Baxter', model: '1723633' }), true);
  assert.equal(isIdentifiable({ ...blank, udi: '00887761967519' }), true);
});

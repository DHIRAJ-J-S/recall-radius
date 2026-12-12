// Turns an equipment export into device rows. Runs in the browser and in tests.

export const MAX_DEVICES = 10000;

const COLUMNS = {
  assetTag: ['asset tag', 'asset', 'asset id', 'asset number', 'tag', 'equipment id', 'control number', 'id'],
  name: ['name', 'device', 'device name', 'description', 'equipment', 'device type'],
  manufacturer: ['manufacturer', 'mfr', 'make', 'vendor', 'oem'],
  model: ['model', 'model number', 'model no'],
  catalog: ['catalog', 'catalog number', 'item number', 'ref', 'part number', 'sku'],
  serial: ['serial', 'serial number', 'serial no', 'sn'],
  lot: ['lot', 'lot number', 'batch'],
  udi: ['udi', 'udi di', 'di', 'gtin', 'barcode'],
  location: ['location', 'department', 'unit', 'ward', 'room'],
};

/** A device with no manufacturer, or nothing that names its model, can hardly ever be matched. */
export const isIdentifiable = (d) => Boolean(d.udi || (d.manufacturer && (d.model || d.catalog)));

/** Splits delimited text into rows, honouring quotes, escaped quotes and newlines in cells. */
export function parseDelimited(text) {
  const source = text.replace(/^\uFEFF/, '');
  const header = source.split(/\r?\n/, 1)[0];
  const delimiter = [',', ';', '\t'].reduce((a, b) => (header.split(b).length > header.split(a).length ? b : a));
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (source[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === delimiter) { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (quoted) throw new Error('The file has an opening quote that is never closed.');
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((value) => value.trim()));
}

/** Returns { devices, errors }. Any error means the file should not be imported. */
export function parseInventory(text) {
  let rows;
  try {
    rows = parseDelimited(text);
  } catch (error) {
    return { devices: [], errors: [error.message] };
  }
  if (rows.length < 2) return { devices: [], errors: ['The file needs a header row and at least one device.'] };

  const header = rows[0].map((h) => h.trim().toLowerCase().replace(/[_\-.#]+/g, ' ').replace(/\s+/g, ' ').trim());
  const position = {};
  for (const [field, names] of Object.entries(COLUMNS)) {
    position[field] = names.map((n) => header.indexOf(n)).find((i) => i >= 0) ?? -1;
  }
  const errors = [];
  if (position.assetTag < 0) errors.push('Missing an "Asset tag" column.');
  if (position.manufacturer < 0) errors.push('Missing a "Manufacturer" column.');
  if (position.model < 0 && position.catalog < 0 && position.udi < 0) errors.push('Include at least one of "Model", "Catalog number" or "UDI".');
  if (rows.length - 1 > MAX_DEVICES) errors.push(`The file has ${rows.length - 1} devices. The limit is ${MAX_DEVICES}.`);
  if (errors.length) return { devices: [], errors };

  const seen = new Map();
  const devices = rows.slice(1).map((row, i) => {
    const device = {};
    for (const field of Object.keys(COLUMNS)) device[field] = (row[position[field]] ?? '').trim().slice(0, 200);
    const line = i + 2;
    if (!device.assetTag) errors.push(`Row ${line}: asset tag is empty.`);
    else if (seen.has(device.assetTag)) errors.push(`Row ${line}: asset tag ${device.assetTag} is already used on row ${seen.get(device.assetTag)}.`);
    else seen.set(device.assetTag, line);
    for (const field of ['serial', 'udi', 'lot']) {
      if (/^\d(\.\d+)?E\+\d+$/i.test(device[field])) errors.push(`Row ${line}: ${field} "${device[field]}" was rounded by a spreadsheet. Format the column as text and export again.`);
    }
    return device;
  });
  return { devices: errors.length ? [] : devices, errors };
}

/** Reads a file handed over by Forge's file picker, which may be base64, a data URL or plain text. */
export function decodeFile(data) {
  const body = data.replace(/^data:[^,]*;base64,/, '');
  const compact = body.replace(/\s/g, '');
  const isBase64 = compact.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(compact);
  if (!isBase64) return body;
  const bytes = Uint8Array.from(atob(compact), (c) => c.charCodeAt(0));
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) throw new Error('This is an Excel workbook. Save it as CSV and choose that file.');
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes); // what older versions of Excel write
  }
}

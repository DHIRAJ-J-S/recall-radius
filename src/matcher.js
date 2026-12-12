// Decides whether a device in the inventory is covered by an FDA recall.
//
// Three verdicts, strongest first:
//   affected    the recall names this exact unit, or says it covers every unit
//   review      the recall may cover this unit, but the text does not settle it
//   not_listed  the model is recalled, but this unit's number is not in the list
// No verdict means the recall is about some other product.
//
// When the text is ambiguous the answer is always "review", never "not_listed".

export const VERDICT_RANK = { affected: 3, review: 2, not_listed: 1 };

const TOKEN = /[A-Z0-9][A-Z0-9\-./]*/g;
const DATE_LIKE = /^\d{1,4}[/.-]\d{1,2}([/.-]\d{1,4})?$/;

const FIRM_NOISE = new Set(
  ('INC LLC LTD LIMITED CORP CORPORATION CO COMPANY GMBH KG AG SA BV NV PLC LP SRL SPA AB AS PTY USA US ' +
    'THE AND OF FOR MEDICAL MEDICALS HEALTHCARE HEALTH CARE SYSTEMS SYSTEM TECHNOLOGIES TECHNOLOGY DEVICES ' +
    'DEVICE INTERNATIONAL GLOBAL AMERICA AMERICAS NORTH PRODUCTS INDUSTRIES GROUP HOLDINGS MANUFACTURING ' +
    'SCIENTIFIC SCIENCES LABORATORIES LABORATORY SOLUTIONS INSTRUMENTS SURGICAL DIAGNOSTICS').split(' ')
);
const NAME_NOISE = new Set(
  'THE AND OF FOR WITH SYSTEM DEVICE MEDICAL MODEL UNIT SET KIT SERIES VERSION PRODUCT EQUIPMENT'.split(' ')
);

const ALL_UNITS = /\bALL\s+(?:AFFECTED\s+)?(?:SERIAL(?:\s+(?:NUMBERS?|NOS?\.?|#S?))?S?|LOTS?(?:\s+(?:NUMBERS?|NOS?\.?|CODES?))?|UNITS|DEVICES|BATCHES)\b([^;.\n]{0,60})/g;
// "Serial Numbers: All."
const LIST_IS_ALL = /\b(?:SERIALS?|LOTS?|SN)(?:\s*\/\s*(?:SERIAL|LOT))?(?:\s+(?:NUMBERS?|NOS?\.?|CODES?)(?:\(S\))?)?\s*:\s*ALL\b([^;.\n]{0,60})/g;
const OPEN_ENDED = /\b(?:TO|THROUGH|THRU|RANGES?|RANGING|PRIOR|BEFORE|AFTER|ABOVE|BELOW|UP|BETWEEN|HIGHER|LOWER|EARLIER|LATER|STARTING|STARTS?|BEGINNING|BEGINS?|ENDING|LESS|GREATER|SEE|VISIT|CONTACT|ATTACHED|ATTACHMENT|WEBSITE|EXCEPT|EXCLUDING|ETC)\b|[<>*]|\bX{2,}\b/;
const RANGE = /([A-Z0-9][A-Z0-9-]*)(?:\s*(?:\bTO\b|\bTHROUGH\b|\bTHRU\b|[–—])\s*|\s+-\s+)([A-Z0-9][A-Z0-9-]*)/g;
const TIGHT_RANGE = /(?<![A-Z0-9-])([A-Z]*\d{6,})-([A-Z]*\d{6,})(?![A-Z0-9-])/g;

// Two numbers joined by a dash that the rules above did not accept as a range.
const PAIR = /(?<![A-Z0-9-])([A-Z]*)(\d{3,})\s*[-–—]\s*([A-Z]*)(\d{2,})(?![A-Z0-9-])/g;

const alnum = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// Leading zeros differ between a 12, 13 and 14 digit barcode of the same product.
export const normalizeId = (s) => {
  const id = alnum(s);
  return /^\d+$/.test(id) ? id.replace(/^0+(?=\d)/, '') : id;
};

const words = (s) =>
  String(s ?? '').toUpperCase().replace(/&/g, ' ').replace(/[^A-Z0-9]+/g, ' ').trim().split(' ').filter(Boolean);

const firmWords = (s) => words(s).filter((w) => w.length > 1 && !FIRM_NOISE.has(w));
const nameWords = (s) => words(s).filter((w) => w.length > 2 && !NAME_NOISE.has(w));
const shapeOf = (s) => alnum(s).replace(/[A-Z]/g, 'A').replace(/\d/g, '9');

const GROUP_END = '\x1d';

/** Reads the fields of a scan without brackets, such as "010081150503032021IVX-20417". */
function parseRawScan(text) {
  const found = { di: text.slice(2, 16), serial: '', lot: '' };
  let rest = text.slice(16);
  while (rest) {
    if (rest[0] === GROUP_END) rest = rest.slice(1);
    else if (/^1[1-7]\d{6}/.test(rest)) rest = rest.slice(8); // dates
    else if (/^(?:10|21)./.test(rest)) {
      const end = rest.indexOf(GROUP_END);
      const value = end < 0 ? rest.slice(2) : rest.slice(2, end);
      const isLot = rest.startsWith('10');
      // Some scanners drop the separator, so "10AB2199" may be a lot followed by a serial number.
      if (isLot && end < 0 && value.includes('21')) return { ...found, lot: '' };
      found[isLot ? 'lot' : 'serial'] = value.trim();
      rest = end < 0 ? '' : rest.slice(end);
    } else break;
  }
  return found;
}

/** Reads the device identifier, serial and lot out of a UDI, typed or scanned. */
export function parseUdi(raw) {
  const text = String(raw ?? '').trim().replace(/^\][A-Za-z]\d/, '');
  const part = (ai) => text.match(new RegExp(`\\(${ai}\\)([^(]+)`))?.[1].trim() ?? '';
  if (text.includes('(01)')) return { di: part('01'), serial: part('21'), lot: part('10') };
  if (/^01\d{14}/.test(text)) return parseRawScan(text);
  // HIBC labels put the product first: "+M335400021/$$3231231A99".
  return { di: text.startsWith('+') ? text.split('/')[0] : text, serial: '', lot: '' };
}

/** Indexes text as normalized identifier -> position, so evidence can be quoted back. */
function indexTokens(text) {
  const index = new Map();
  const add = (token, at) => {
    const id = normalizeId(token);
    if (id && !index.has(id)) index.set(id, { at, length: token.length, raw: token });
  };
  let previous = null;
  // Sentences often run together, as in "04048675556176.Serial Numbers".
  for (const match of text.replace(/\.(?=[A-Z]{3})/g, ' ').matchAll(TOKEN)) {
    const token = match[0].replace(/[-./]+$/, '');
    if (!token) continue;
    add(token, match.index);
    if (token.includes('/') && !DATE_LIKE.test(token)) {
      let offset = match.index;
      for (const piece of token.split('/')) {
        add(piece, offset);
        offset += piece.length + 1;
      }
    }
    // "MX 450" in the recall should match "MX450" in the inventory.
    if (previous && /^[A-Z]{1,4}$/.test(previous.token) && /^\d/.test(token) && text.slice(previous.end, match.index) === ' ') {
      add(previous.token + token, previous.at);
    }
    previous = { token, at: match.index, end: match.index + token.length };
  }
  return index;
}

/** Splits "TDNM1-2406" into its prefix and the number that counts up. */
function splitNumber(id) {
  const match = String(id).trim().toUpperCase().match(/^(.*?)(\d+)$/);
  return match && { prefix: alnum(match[1]), digits: match[2].length, value: BigInt(match[2]) };
}

/** Limits such as "Software Version 1.05.15.00", which an equipment list cannot confirm. */
const SOFTWARE = /\bSOFTWARE(?:\s+(?:VERSIONS?|VER\.?|REV(?:ISIONS?|\.)?))?(?:\s+NUMBERS?)?[\s:#]*V?\d+(?:\.\d+)*|\bVERSIONS?[\s:#]*\d+(?:\.\d+)+|\bV\.?\s?\d+(?:\.\d+)+/;

const isYear = (s) => /^(19|20)\d\d$/.test(s);

/**
 * Splits the text into ranges that can be trusted, pairs of numbers that only look like a range,
 * and the remaining text at its original positions.
 */
function readRanges(text) {
  const ranges = [];
  const unclear = [];
  const collect = (whole, from, to) => {
    const a = splitNumber(from);
    const b = splitNumber(to);
    if (!a || !b || DATE_LIKE.test(from) || (isYear(from) && isYear(to))) return whole;
    if (a.prefix === b.prefix && a.digits === b.digits && b.value > a.value && a.digits >= 3) {
      ranges.push({ prefix: a.prefix, digits: a.digits, from: a.value, to: b.value, quote: whole.trim() });
      return ' '.repeat(whole.length);
    }
    return whole;
  };
  const rest = text.replace(RANGE, collect).replace(TIGHT_RANGE, collect);
  for (const match of rest.matchAll(PAIR)) {
    const from = BigInt(match[2]);
    // "12345-99" is short for "12345-12399".
    const to = BigInt(match[4].length < match[2].length ? match[2].slice(0, -match[4].length) + match[4] : match[4]);
    if (to > from) unclear.push({ from, to, at: match.index, length: match[0].length });
  }
  return { ranges, unclear, rest };
}

/** Prepares one openFDA recall record for matching against many devices. */
export function prepareRecall(recall) {
  const product = String(recall.product_description ?? '');
  const code = String(recall.code_info ?? '');
  const productUpper = product.toUpperCase();
  const codeUpper = code.toUpperCase();
  const { ranges, unclear, rest } = readRanges(codeUpper);
  const codeTokens = indexTokens(codeUpper);
  // FDA's form prints "Lot Code:" above every list, and some firms head one list "Serial/Lot".
  const headings = codeUpper
    .replace(/\bLOT CODE:\s*(?=(?:[A-Z]+[\s/#:]+){0,3}(?:SERIAL|MODEL|UDI|GTIN|PRODUCT|SOFTWARE|DEVICE))/g, ' ')
    .replace(/\bSERIALS?(?: NUMBERS?)?\s*(?:\/|\bOR\b)\s*LOTS?\b|\bLOTS?(?: NUMBERS?)?\s*(?:\/|\bOR\b)\s*SERIALS?\b/g, 'SERIAL');
  return {
    recall,
    product,
    code,
    productTokens: indexTokens(productUpper),
    codeTokens,
    phrases: ` ${words(product).join(' ')} `,
    firm: new Set(words(recall.recalling_firm)),
    productWords: new Set(words(product)),
    ranges,
    unclear,
    openEnded: rest.match(OPEN_ENDED),
    software: productUpper.match(SOFTWARE) ?? codeUpper.match(SOFTWARE),
    mentionsSerial: /\bSERIALS?\b|\bS\/?NS?\b/.test(headings),
    mentionsLot: /\bLOTS?\b|\bBATCH(?:ES)?\b/.test(headings),
    allUnits: readAllUnits(codeUpper),
    shapes: null,
  };
}

function readAllUnits(code) {
  const match = [...code.matchAll(ALL_UNITS)][0] ?? [...code.matchAll(LIST_IS_ALL)][0];
  if (!match) return null;
  const tail = match[1].replace(/^[\s,)"'\]*]+/, '').replace(/^(?:(?:ARE|IS|WERE)\s+)?(?:AFFECTED|IMPACTED|INCLUDED)\b[\s*]*/, '');
  // "All lots: A123, A124" is a list of lots, not every lot.
  const startsList = /^:\s*(?=[A-Z-]*\d)[A-Z0-9-]{1,11}(?![A-Z0-9-])/.test(tail);
  return { at: match.index, length: match[0].length - match[1].length, qualified: startsList || /^[A-Z0-9<>]/.test(tail) };
}

/** Shapes of listed unit numbers, e.g. "SN12345" is "AA99999". Built only when needed. */
function unitShapes(prepared) {
  if (!prepared.shapes) {
    prepared.shapes = new Set();
    for (const { raw } of prepared.codeTokens.values()) {
      if (/\d/.test(raw) && alnum(raw).length >= 4 && !DATE_LIKE.test(raw)) prepared.shapes.add(shapeOf(raw));
    }
  }
  return prepared.shapes;
}

function quote(text, at, length, radius = 60) {
  const from = Math.max(0, at - radius);
  const to = Math.min(text.length, at + length + radius);
  return `${from > 0 ? '…' : ''}${text.slice(from, to).replace(/\s+/g, ' ').trim()}${to < text.length ? '…' : ''}`;
}

export function matchesFirm(prepared, manufacturer) {
  return firmWords(manufacturer).some((w) => prepared.firm.has(w) || prepared.productWords.has(w));
}

/** How the recall's product relates to the device's product. */
function matchProduct(prepared, device) {
  const { di } = parseUdi(device.udi);
  const diId = normalizeId(di);
  if (diId.length >= 8) {
    const hit = prepared.codeTokens.get(diId) ?? prepared.productTokens.get(diId);
    if (hit) return { sure: true, by: `UDI ${di}` };
  }
  const sameFirm = matchesFirm(prepared, device.manufacturer);
  for (const id of [device.model, device.catalog]) {
    const norm = normalizeId(id);
    if (norm.length < 2) continue;
    const found =
      prepared.productTokens.has(norm) ||
      prepared.codeTokens.has(norm) ||
      (/\s/.test(id.trim()) && prepared.phrases.includes(` ${words(id).join(' ')} `));
    if (!found) continue;
    if (sameFirm) return { sure: true, by: `model ${id}` };
    const distinctive = norm.length >= 6 || (norm.length >= 5 && /[A-Z]/.test(norm) && /\d/.test(norm));
    if (distinctive) {
      return { sure: false, by: `model ${id}`, doubt: `Model ${id} appears in the recall, but the recalling firm is ${prepared.recall.recalling_firm}.` };
    }
  }
  if (!sameFirm) return null;

  const wanted = [...new Set(nameWords(device.name))].filter((w) => !firmWords(device.manufacturer).includes(w));
  const shared = wanted.filter((w) => prepared.productWords.has(w));
  const needed = device.model || device.catalog ? 1 : 0.6;
  if (shared.length >= 2 && shared.length / wanted.length >= needed) {
    return { sure: false, by: 'name', doubt: 'Same manufacturer and a matching product name, but the model number could not be confirmed.' };
  }
  return { sure: false, by: null };
}

function findUnit(prepared, kind, value) {
  const id = normalizeId(value);
  if (alnum(value).length < 4) return null;
  const hit = prepared.codeTokens.get(id);
  if (hit) {
    return {
      exact: !/^\d{4}$/.test(alnum(value)),
      why: `${kind} ${value} is listed in the recall.`,
      evidence: quote(prepared.code, hit.at, hit.length),
    };
  }
  const own = splitNumber(value);
  const range = own && prepared.ranges.find(
    (r) => r.prefix === own.prefix && r.digits === own.digits && own.value >= r.from && own.value <= r.to
  );
  return range ? { exact: true, why: `${kind} ${value} falls inside a recalled range.`, evidence: range.quote } : null;
}

const listed = (text, limit = 200) => {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
};

/** Returns { verdict, why, evidence } or null when the recall is about another product. */
export function matchDevice(prepared, device) {
  const product = matchProduct(prepared, device);
  if (!product) return null;

  const udi = parseUdi(device.udi);
  const serial = String(device.serial || udi.serial || '').trim();
  const lot = String(device.lot || udi.lot || '').trim();
  const modelIds = [device.model, device.catalog].map(normalizeId);
  const unit =
    (serial && !modelIds.includes(normalizeId(serial)) && findUnit(prepared, 'Serial number', serial)) ||
    (lot && !modelIds.includes(normalizeId(lot)) && findUnit(prepared, 'Lot', lot)) ||
    null;

  if (!product.by) {
    // Same firm, different or unknown product: only an exact unit number is worth a look.
    if (!unit?.exact || alnum(serial || lot).length < 6) return null;
    return { verdict: 'review', why: `${unit.why} The model number does not match, so confirm the product.`, evidence: unit.evidence };
  }
  if (unit) {
    if (product.sure && unit.exact) return { verdict: 'affected', why: unit.why, evidence: unit.evidence };
    return { verdict: 'review', why: `${unit.why} ${product.doubt ?? 'The number is short, so confirm it is not a coincidence.'}`, evidence: unit.evidence };
  }
  const evidence = listed(prepared.code || prepared.product);
  if (!product.sure) return { verdict: 'review', why: product.doubt, evidence: listed(prepared.product), nameOnly: product.by === 'name' };

  if (prepared.allUnits) {
    const { at, length, qualified } = prepared.allUnits;
    const phrase = quote(prepared.code, at, length);
    const listsUnits = (serial && unitShapes(prepared).has(shapeOf(serial))) || (lot && unitShapes(prepared).has(shapeOf(lot)));
    if (prepared.software) {
      const source = prepared.software.input === prepared.product.toUpperCase() ? prepared.product : prepared.code;
      return {
        verdict: 'review',
        why: 'The recall covers every unit with a certain software version. Check the version on the device.',
        evidence: quote(source, prepared.software.index, prepared.software[0].length),
      };
    }
    if (!qualified && !listsUnits) return { verdict: 'affected', why: `The recall covers every unit of ${product.by}.`, evidence: phrase };
    return { verdict: 'review', why: 'The recall covers all units under a condition. Read the condition and confirm.', evidence: phrase };
  }
  if (!serial && !lot) {
    return { verdict: 'review', why: 'The model is recalled, but the inventory has no serial or lot number to compare.', evidence };
  }
  if (!prepared.mentionsSerial && !prepared.mentionsLot) {
    return { verdict: 'review', why: 'The model is recalled and the recall gives no serial or lot numbers, so every unit may be covered.', evidence };
  }
  if (prepared.openEnded) {
    return { verdict: 'review', why: 'The model is recalled, but the affected units are described in words that need a person to read.', evidence: quote(prepared.code, prepared.openEnded.index, prepared.openEnded[0].length, 100) };
  }
  // Ruling a unit out needs a list of the same kind of number, written the same way.
  const checks = [
    [serial, prepared.mentionsSerial],
    [lot, prepared.mentionsLot],
  ];
  const comparable =
    (!prepared.mentionsSerial || serial) && (!prepared.mentionsLot || lot) &&
    checks.every(([value, mentioned]) => !mentioned || unitShapes(prepared).has(shapeOf(value)));
  const outsideRanges =
    !prepared.ranges.length ||
    [serial, lot].filter(Boolean).map(splitNumber).some((own) => own && prepared.ranges.some((r) => r.prefix === own.prefix && r.digits === own.digits));
  if (!comparable || !outsideRanges) {
    return { verdict: 'review', why: 'The model is recalled, but the recall and the inventory use different kinds of unit numbers.', evidence };
  }
  for (const value of [serial, lot].filter(Boolean)) {
    const own = splitNumber(value);
    const pair = prepared.unclear.find((r) => !own || (own.value >= r.from && own.value <= r.to));
    if (pair) {
      return { verdict: 'review', why: `${value} may fall inside a range in the recall, but the range is not written clearly.`, evidence: quote(prepared.code, pair.at, pair.length) };
    }
  }
  for (const value of [serial, lot].filter((v) => alnum(v).length >= 5)) {
    const own = alnum(value);
    for (const { raw, at, length } of prepared.codeTokens.values()) {
      const other = alnum(raw);
      if (other !== own && other.length >= 5 && (other.startsWith(own) || own.startsWith(other))) {
        return { verdict: 'review', why: `${value} is close to ${raw} in the recall, but not identical.`, evidence: quote(prepared.code, at, length) };
      }
    }
  }
  return { verdict: 'not_listed', why: `The model is recalled, but ${serial ? `serial number ${serial}` : `lot ${lot}`} is not in the published list.`, evidence };
}

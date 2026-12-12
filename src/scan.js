// Compares a project's equipment with FDA recalls and saves the result as cases.
import { isIdentifiable } from './csv.js';
import { classesForEvents, recallsForEvents, recallsForModels, recentRecalls, spellings } from './fda.js';
import { VERDICT_RANK, matchDevice, matchesFirm, normalizeId, parseUdi, prepareRecall } from './matcher.js';
import * as store from './store.js';

export const FEED_DAYS = 365;
const OLDER_SEARCH_MS = 10 * 60 * 1000; // leaves time to save before the 15 minute limit

/** Groups devices so each recall is compared only with plausible candidates. */
export function indexInventory(devices) {
  const byFirm = new Map();
  const byProductId = new Map();
  const add = (map, key, device) => (map.has(key) ? map.get(key).push(device) : map.set(key, [device]));
  for (const device of devices) {
    add(byFirm, device.manufacturer, device);
    const ids = [device.model, device.catalog, parseUdi(device.udi).di].map(normalizeId).filter((id) => id.length >= 5);
    for (const id of new Set(ids)) add(byProductId, id, device);
  }
  return { byFirm, byProductId };
}

function candidates(prepared, index) {
  const found = new Set();
  for (const [firm, devices] of index.byFirm) if (matchesFirm(prepared, firm)) devices.forEach((d) => found.add(d));
  for (const [id, devices] of index.byProductId) {
    if (prepared.productTokens.has(id) || prepared.codeTokens.has(id)) devices.forEach((d) => found.add(d));
  }
  return found;
}

const clean = (text, limit) => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
};

export function titleOf(product) {
  const flat = clean(product, 1000).replace(/^(?:(?:brand|generic|product|trade|device)\s+name\s*:\s*)+/i, '');
  return clean(flat.split(/;|\. |\sREF\b|, (?=REF|Model|Item|Catalog|v\d)|\s(?:Model|Product Name|Generic Name|Software Version)\b.*:/i)[0], 90);
}

/** Adds the matches from one page of FDA records to `events`. Finished recalls count only if asked for. */
export function collect(records, index, events, { finished = false } = {}) {
  for (const record of records) {
    const ended = record.recall_status === 'Terminated';
    if ((ended && !finished) || !record.res_event_number) continue;
    const prepared = prepareRecall(record);
    for (const device of candidates(prepared, index)) {
      const result = matchDevice(prepared, device);
      if (!result) continue;
      const { nameOnly = false, ...match } = result;
      const event = record.res_event_number;
      if (!events.has(event)) {
        events.set(event, {
          event,
          firm: record.recalling_firm ?? '',
          title: titleOf(record.product_description),
          reason: clean(record.reason_for_recall, 1500),
          action: clean(record.action, 3000),
          posted: record.event_date_posted ?? '',
          recalls: new Map(),
          units: new Map(),
          nameOnly: new Set(),
          ended: true,
        });
      }
      const entry = events.get(event);
      if (!ended) entry.ended = false;
      entry.recalls.set(record.product_res_number, { number: record.product_res_number, id: record.cfres_id, product: clean(record.product_description, 300) });
      // One event often covers several products. A record that names this exact model decides over
      // a sibling record that only shares words with the device's name.
      const previous = entry.units.get(device.assetTag);
      const wasNameOnly = entry.nameOnly.has(device.assetTag);
      const stronger =
        !previous || (wasNameOnly === nameOnly ? VERDICT_RANK[match.verdict] > VERDICT_RANK[previous.verdict] : wasNameOnly);
      if (stronger) {
        if (nameOnly) entry.nameOnly.add(device.assetTag);
        else entry.nameOnly.delete(device.assetTag);
        const { assetTag, name, manufacturer, model, serial, lot, location } = device;
        entry.units.set(assetTag, { assetTag, name, manufacturer, model, serial, lot, location, recall: record.product_res_number, ...match });
      }
    }
  }
}

/** Splits an event into the case record and its device rows, strongest verdict first. */
export function toCase(entry, classification) {
  const units = [...entry.units.values()].sort(
    (a, b) => VERDICT_RANK[b.verdict] - VERDICT_RANK[a.verdict] || a.assetTag.localeCompare(b.assetTag)
  );
  const counts = { affected: 0, review: 0, not_listed: 0 };
  const required = {};
  for (const unit of units) {
    counts[unit.verdict]++;
    if (unit.verdict !== 'not_listed') required[store.hashTag(unit.assetTag)] = unit.verdict;
  }
  // Title the case after the product the most serious match belongs to.
  const lead = entry.recalls.get(units[0].recall);
  const { event, firm, reason, action, posted, ended } = entry;
  return {
    found: { event, firm, reason, action, posted, ended, title: titleOf(lead.product), classification: classification ?? '', recalls: [...entry.recalls.values()].slice(0, 100), counts, required },
    units,
  };
}

function olderModels(devices) {
  const models = new Set();
  for (const device of devices) {
    const { di } = parseUdi(device.udi);
    for (const id of [device.model, device.catalog, ...(di.length >= 8 ? spellings(di) : [])]) {
      if (normalizeId(id).length >= 4) models.add(id);
    }
  }
  return [...models];
}

/** Cases whose devices are still owned but which the normal sweep no longer explains. */
function lostCases(before, events, devices) {
  const owned = new Set(devices.map((d) => store.hashTag(d.assetTag)));
  return [...before.values()]
    .filter(({ found }) => {
      const units = events.get(found.event)?.units;
      const matched = new Set(units ? [...units.keys()].map(store.hashTag) : []);
      return Object.keys(found.required).some((hash) => owned.has(hash) && !matched.has(hash));
    })
    .map(({ found }) => found.event);
}

/** Counts devices that need a fresh look: newly matched, or now named outright by the FDA. */
const countNews = (now, old) =>
  Object.entries(now).filter(([hash, verdict]) => !(hash in old) || (verdict === 'affected' && old[hash] === 'review')).length;

/**
 * Runs a full check. Before it counts as finished, `followUp` gets the cases people already work on
 * that have devices needing a fresh look since the last check.
 */
export async function scanProject(projectId, followUp) {
  const startedAt = new Date().toISOString();
  await store.saveSync(projectId, { status: 'running', startedAt });
  try {
    const devices = await store.getInventory(projectId);
    const index = indexInventory(devices);
    const events = new Map();
    const seen = new Set();
    let checked = 0;
    const read = (page, options) => {
      collect(page, index, events, options);
      checked += page.length;
      for (const record of page) seen.add(record.res_event_number);
    };
    for await (const page of recentRecalls(FEED_DAYS)) read(page);
    const older = recallsForModels(olderModels(devices), { until: Date.parse(startedAt) + OLDER_SEARCH_MS });
    let step = await older.next();
    for (; !step.done; step = await older.next()) read(step.value);
    const cutShort = step.value;

    const before = new Map((await store.loadCases(projectId)).map((c) => [c.found.event, c]));
    // When the FDA ends a recall, that says nothing about this hospital's devices. Keep the case.
    const lost = lostCases(before, events, devices);
    for await (const page of recallsForEvents(lost)) read(page, { finished: true });

    // An event where every match was ruled out needs no action, so it gets no case.
    const relevant = [...events.values()].filter((e) => [...e.units.values()].some((u) => u.verdict !== 'not_listed'));
    const classes = await classesForEvents(relevant.map((e) => e.event));
    const firstCheck = before.size === 0;
    const grown = [];
    for (const entry of relevant) {
      const { found, units } = toCase(entry, classes[entry.event]);
      const old = before.get(found.event);
      await store.saveCase(projectId, { ...found, isNew: !old && !firstCheck }, units);
      const added = old ? countNews(found.required, old.found.required) : 0;
      if (added && (old.state.issue || old.state.closed)) grown.push({ event: found.event, added });
      before.delete(found.event);
    }
    // Cases that no longer match are dropped only if nobody has worked on them, and never because
    // the FDA service left the recall out of its answer.
    for (const [event, { state, outcomes }] of before) {
      if (lost.includes(event) && !seen.has(event)) continue;
      if (!state.issue && !state.closed && !Object.keys(outcomes).length) await store.deleteCase(projectId, event);
    }
    await followUp?.(grown);
    await store.saveSync(projectId, {
      status: 'done', startedAt, finishedAt: new Date().toISOString(),
      checked, devices: devices.length, cases: relevant.length,
      unidentified: devices.filter((d) => !isIdentifiable(d)).length,
      cutShort: cutShort.slice(0, 20), cutShortTotal: cutShort.length,
    });
  } catch (error) {
    console.error('Recall check failed', error);
    await store.saveSync(projectId, { status: 'failed', startedAt, finishedAt: new Date().toISOString(), error: error.message });
    throw error;
  }
}

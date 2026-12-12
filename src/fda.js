// Read-only client for the public openFDA device recall data.
import { fetch } from '@forge/api';
import { parseUdi } from './matcher.js';

const BASE = 'https://api.fda.gov/device';
const PAGE = 50; // some records are very long: 100 can exceed 10 MB
const RETRIES = 4;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const compactDate = (date) => date.toISOString().slice(0, 10).replace(/-/g, '');
const phrase = (value) => `"${String(value).replace(/["\\]/g, ' ').replace(/\s+/g, ' ').trim()}"`;

async function query(endpoint, search, { limit = PAGE, skip = 0 } = {}) {
  const params = new URLSearchParams({ search, limit: String(limit), skip: String(skip) });
  if (process.env.OPENFDA_API_KEY) params.set('api_key', process.env.OPENFDA_API_KEY);
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(`${BASE}/${endpoint}.json?${params}`);
    if (response.ok) {
      const body = await response.json();
      return { results: body.results ?? [], total: body.meta?.results?.total ?? 0 };
    }
    // openFDA answers "no matches" with a 404.
    if (response.status === 404) return { results: [], total: 0 };
    const temporary = response.status === 429 || response.status >= 500;
    if (!temporary || attempt === RETRIES) throw new Error(`The FDA recall service answered with error ${response.status}.`);
    await sleep(1000 * 2 ** attempt);
  }
}

/** Yields pages of every recall posted in the last `days` days. */
export async function* recentRecalls(days, now = new Date()) {
  const from = new Date(now.getTime() - days * 86400000);
  const search = `event_date_posted:[${compactDate(from)} TO ${compactDate(now)}]`;
  for (let skip = 0; ; skip += PAGE) {
    const { results, total } = await query('recall', search, { skip });
    if (results.length) yield results;
    if (!results.length || skip + PAGE >= total) return;
  }
}

/**
 * Finds recalls of any age that mention one of these model numbers and are not finished.
 * Returns the model numbers that were not read in full, because there were too many results or
 * because the time given by `until` ran out.
 */
export async function* recallsForModels(models, { group = 10, maxPages = 20, until = Infinity } = {}) {
  const cutShort = [];
  for (let i = 0; i < models.length; i += group) {
    if (Date.now() > until) return [...cutShort, ...models.slice(i)];
    const batch = models.slice(i, i + group);
    const any = batch.map((m) => `product_description:${phrase(m)} OR code_info:${phrase(m)}`).join(' OR ');
    const search = `(${any}) AND NOT recall_status:"Terminated"`;
    for (let page = 0; ; page++) {
      const { results, total } = await query('recall', search, { skip: page * PAGE });
      if (results.length) yield results;
      if (!results.length || (page + 1) * PAGE >= total) break;
      if (page + 1 === maxPages) {
        cutShort.push(...batch);
        break;
      }
    }
  }
  return cutShort;
}

/** Every record of these recall events, finished or not. */
export async function* recallsForEvents(events) {
  for (let i = 0; i < events.length; i += 10) {
    const search = `res_event_number:(${events.slice(i, i + 10).map(phrase).join(' OR ')})`;
    for (let skip = 0; ; skip += PAGE) {
      const { results, total } = await query('recall', search, { skip });
      if (results.length) yield results;
      if (!results.length || skip + PAGE >= total) break;
    }
  }
}

/** A barcode number as the FDA may have written it, with and without leading zeros. */
export const spellings = (di) => [...new Set([di, di.replace(/^0+(?=\d)/, '')])].filter(Boolean);

/** Recalls worth comparing with one device, for an on-the-spot check. */
export async function recallsForDevice({ model, catalog, udi, ...device }) {
  const scanned = parseUdi(udi);
  const serial = device.serial || scanned.serial;
  const lot = device.lot || scanned.lot;
  const terms = [];
  for (const id of [model, catalog]) if (id) terms.push(`product_description:${phrase(id)}`, `code_info:${phrase(id)}`);
  for (const id of [serial, lot, ...spellings(scanned.di)]) if (id) terms.push(`code_info:${phrase(id)}`);
  if (!terms.length) return { results: [], total: 0 };
  return query('recall', `(${terms.join(' OR ')}) AND NOT recall_status:"Terminated"`);
}

/** Maps recall event numbers to their FDA class: "Class I" is the most serious. */
export async function classesForEvents(events) {
  const classes = {};
  for (let i = 0; i < events.length; i += 10) {
    const search = `event_id:(${events.slice(i, i + 10).map(phrase).join(' OR ')})`;
    for (let skip = 0; ; skip += PAGE) {
      const { results, total } = await query('enforcement', search, { skip });
      for (const { event_id: event, classification } of results) {
        const known = classes[event];
        if (/^Class I+$/.test(classification) && (!known || classification.length < known.length)) classes[event] = classification;
      }
      if (!results.length || skip + PAGE >= total) break;
    }
  }
  return classes;
}

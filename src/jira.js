// Jira REST calls. `as` is api.asUser() for people and api.asApp() for scheduled work.
import api, { route } from '@forge/api';

/** A problem the person can understand and act on. Its message is shown as is. */
export class UserError extends Error {}

async function request(as, path, options = {}) {
  const response = await as.requestJira(path, {
    ...options,
    headers: { Accept: 'application/json', ...(options.body ? { 'Content-Type': 'application/json' } : {}) },
    body: options.body && JSON.stringify(options.body),
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => ({}));
    const reasons = [...(detail.errorMessages ?? []), ...Object.values(detail.errors ?? {})].join(' ');
    const error = new UserError(reasons || `Jira answered with error ${response.status}.`);
    error.status = response.status;
    throw error;
  }
  return response.status === 204 ? null : response.json();
}

export async function can(projectId, permission) {
  const path = route`/rest/api/3/mypermissions?projectId=${projectId}&permissions=${permission}`;
  const result = await request(api.asUser(), path).catch((error) => {
    // Jira answers 404 for a project this person cannot see.
    if (error.status === 404) return null;
    throw error;
  });
  return result?.permissions?.[permission]?.havePermission === true;
}

export const getProjectByKey = (key) => request(api.asUser(), route`/rest/api/3/project/${key}`);

export async function currentUser() {
  const { accountId, displayName } = await request(api.asUser(), route`/rest/api/3/myself`);
  return { accountId, name: displayName };
}

/** The current name of an account, or null if it no longer exists. */
export async function getUserName(as, accountId) {
  const user = await request(as, route`/rest/api/3/user?accountId=${accountId}`).catch((error) => {
    if (error.status === 404) return null;
    throw error;
  });
  return user?.displayName ?? null;
}

// --- Atlassian Document Format

const text = (value, marks) => ({ type: 'text', text: String(value), ...(marks ? { marks } : {}) });
export const paragraph = (value) => ({ type: 'paragraph', content: value ? [text(value)] : [] });
export const heading = (value) => ({ type: 'heading', attrs: { level: 3 }, content: [text(value)] });
export const linkTo = (label, href) => ({ type: 'paragraph', content: [text(label, [{ type: 'link', attrs: { href } }])] });
export const table = (header, rows) => ({
  type: 'table',
  content: [
    { type: 'tableRow', content: header.map((h) => ({ type: 'tableHeader', content: [paragraph(h)] })) },
    ...rows.map((row) => ({ type: 'tableRow', content: row.map((cell) => ({ type: 'tableCell', content: [paragraph(cell)] })) })),
  ],
});
export const doc = (...content) => ({ type: 'doc', version: 1, content });

// --- Issues

async function pickIssueType(as, projectId) {
  const { issueTypes = [] } = await request(as, route`/rest/api/3/issue/createmeta/${projectId}/issuetypes`);
  const standard = issueTypes.filter((t) => !t.subtask && (t.hierarchyLevel ?? 0) === 0);
  const chosen = standard.find((t) => t.name === 'Task') ?? standard[0];
  if (!chosen) throw new UserError('This project has no work type that RecallRadius can create.');
  return chosen.id;
}

/** Keeps only the extra fields this project's create screen accepts, so none of them can block the issue. */
async function extraFields(as, projectId, typeId, { urgent, dueDate, owner, labels }) {
  const { fields = [] } = await request(as, route`/rest/api/3/issue/createmeta/${projectId}/issuetypes/${typeId}?maxResults=200`);
  const field = (id) => fields.find((f) => f.fieldId === id);
  const extra = {};
  // Jira lists priorities from highest to lowest, whatever a site calls them.
  // Less urgent recalls get the middle one, because some sites use their highest as the default.
  const priorities = field('priority')?.allowedValues ?? [];
  const priority = priorities[urgent ? 0 : Math.floor(priorities.length / 2)];
  if (priority) extra.priority = { id: priority.id };
  if (dueDate && field('duedate')) extra.duedate = dueDate;
  if (labels && field('labels')) extra.labels = labels;
  if (owner && field('assignee') && (await isAssignable(as, projectId, owner))) extra.assignee = { accountId: owner };
  return extra;
}

async function isAssignable(as, projectId, accountId) {
  const people = await request(as, route`/rest/api/3/user/assignable/search?project=${projectId}&accountId=${accountId}`);
  return people.some((person) => person.accountId === accountId);
}

export async function createIssue(as, projectId, summary, description, wanted) {
  const issuetype = { id: await pickIssueType(as, projectId) };
  const extra = await extraFields(as, projectId, issuetype.id, wanted).catch((error) => {
    console.warn(`Created without owner, priority and due date: ${error.message}`);
    return {};
  });
  const { id, key } = await request(as, route`/rest/api/3/issue`, {
    method: 'POST',
    body: { fields: { project: { id: projectId }, issuetype, summary, description, ...extra } },
  });
  return { id, key };
}

export const addComment = (as, issueId, body) =>
  request(as, route`/rest/api/3/issue/${issueId}/comment`, { method: 'POST', body: { body } });

/** Moves an issue in or out of a done status. Returns false when its workflow offers no direct way there. */
export async function moveIssue(as, issueId, toDone) {
  const isThere = (status) => (status.statusCategory.key === 'done') === toDone;
  const { fields } = await request(as, route`/rest/api/3/issue/${issueId}?fields=status`);
  if (isThere(fields.status)) return true;
  const { transitions } = await request(as, route`/rest/api/3/issue/${issueId}/transitions`);
  const step = transitions.find((t) => isThere(t.to));
  if (!step) return false;
  try {
    await request(as, route`/rest/api/3/issue/${issueId}/transitions`, { method: 'POST', body: { transition: { id: step.id } } });
    return true;
  } catch (error) {
    if (error.status === 400) return false; // the transition needs fields only a person can fill in
    throw error;
  }
}

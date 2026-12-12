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

export async function createIssue(as, projectId, summary, description) {
  const issuetype = { id: await pickIssueType(as, projectId) };
  const { id, key } = await request(as, route`/rest/api/3/issue`, {
    method: 'POST',
    body: { fields: { project: { id: projectId }, issuetype, summary, description } },
  });
  return { id, key };
}

export const addComment = (as, issueId, body) =>
  request(as, route`/rest/api/3/issue/${issueId}/comment`, { method: 'POST', body: { body } });

/** Moves an issue to a done status. Returns false when its workflow offers no direct way there. */
export async function finishIssue(as, issueId) {
  const { fields } = await request(as, route`/rest/api/3/issue/${issueId}?fields=status`);
  if (fields.status.statusCategory.key === 'done') return true;
  const { transitions } = await request(as, route`/rest/api/3/issue/${issueId}/transitions`);
  const done = transitions.find((t) => t.to.statusCategory.key === 'done');
  if (!done) return false;
  try {
    await request(as, route`/rest/api/3/issue/${issueId}/transitions`, { method: 'POST', body: { transition: { id: done.id } } });
    return true;
  } catch (error) {
    if (error.status === 400) return false; // the transition needs fields only a person can fill in
    throw error;
  }
}

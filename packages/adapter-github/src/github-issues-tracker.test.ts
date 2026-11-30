// Unit tests with a fake fetch: opening an issue for a person, and whom an issue was opened for.
import { describe, expect, it } from 'vitest';
import { GitHubIssuesTracker } from './github-issues-tracker.ts';

function fakeGitHub(issue: Record<string, unknown>) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const fetchFake = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ method: init?.method ?? 'GET', path: url.pathname, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (url.pathname.endsWith('/comments')) return Response.json([]);
    if (init?.method === 'POST') return Response.json({ number: 7, html_url: 'https://github.com/acme/web/issues/7' }, { status: 201 });
    return Response.json({ number: 7, html_url: 'https://github.com/acme/web/issues/7', title: 'Port the city lookup', state: 'open', created_at: '2026-11-30T00:00:00Z', labels: [{ name: 'factory' }], ...issue });
  }) as typeof fetch;
  return { calls, tracker: new GitHubIssuesTracker({ token: async () => 'tok_test', fetch: fetchFake }) };
}

describe('GitHub issues: opening an issue for someone', () => {
  it('opens it with its labels, and records the person in the body', async () => {
    const { calls, tracker } = fakeGitHub({});
    const ref = await tracker.create('acme/web', { title: 'Port the city lookup', body: 'Same behaviour as City.java.', labels: ['factory'], onBehalfOf: 'Jordan Lee' });
    expect(ref).toEqual({ id: 'acme/web#7', url: 'https://github.com/acme/web/issues/7' });
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/repos/acme/web/issues', body: { title: 'Port the city lookup', labels: ['factory'] } });
    expect((calls[0]!.body as { body: string }).body).toBe('Same behaviour as City.java.\n\n<!-- cradleworks: requester=Jordan%20Lee -->');
  });

  it('reads the person back from an issue an app opened, and never from one a person opened', async () => {
    const body = 'Same behaviour as City.java.\n\n<!-- cradleworks: requester=Jordan%20Lee -->';
    const byApp = await fakeGitHub({ body, user: { login: 'cradleworks[bot]', type: 'Bot' }, performed_via_github_app: { slug: 'cradleworks' } }).tracker.getItem({ id: 'acme/web#7', url: '' });
    expect(byApp.onBehalfOf).toBe('Jordan Lee');
    // Anyone can type the line into an issue of their own: it names no one then.
    const byPerson = await fakeGitHub({ body, user: { login: 'mallory', type: 'User' } }).tracker.getItem({ id: 'acme/web#7', url: '' });
    expect(byPerson.onBehalfOf).toBeUndefined();
    expect(byPerson.author.handle).toBe('mallory');
  });
});

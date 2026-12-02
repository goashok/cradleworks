// For tests only: a Postgres server to test against. CRADLEWORKS_TEST_POSTGRES_URL when set,
// otherwise a throwaway container, removed by `stop` or when the test process exits. A run that is
// killed before either can leave its container behind, so each container is labelled with when it
// expires, and every later call first removes the expired ones.

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { DockerSandbox, findDocker } from '@cradleworks/adapter-local';
import pg from 'pg';

const IMAGE = 'postgres:17-alpine';
/** Label on every test container: the time, in ms since the epoch, after which any run may remove it. */
export const EXPIRES_LABEL = 'cradleworks.test-expires';
/** Far longer than any test file runs. */
const LIFETIME_MS = 60 * 60 * 1000;

/** Removes test containers whose expiry has passed; returns how many. Never throws. */
export function removeExpiredTestContainers(docker: string, now = Date.now()): number {
  try {
    const rows = execFileSync(docker, ['ps', '-a', '--filter', `label=${EXPIRES_LABEL}`, '--format', `{{.ID}} {{.Label "${EXPIRES_LABEL}"}}`], { encoding: 'utf8' });
    const expired = rows.split('\n').map((row) => row.trim().split(' ')).filter(([id, at]) => id && Number(at) < now).map(([id]) => id!);
    if (expired.length > 0) execFileSync(docker, ['rm', '-f', ...expired], { stdio: 'ignore' });
    return expired.length;
  } catch {
    return 0;
  }
}

/** A server for this file: from the environment, or a container started here. */
export async function testServer(): Promise<{ url: string; stop: () => void } | undefined> {
  const given = process.env.CRADLEWORKS_TEST_POSTGRES_URL;
  if (given) return { url: given, stop: () => undefined };
  const docker = findDocker();
  if (!(await DockerSandbox.available(docker))) return undefined;
  removeExpiredTestContainers(docker);
  const password = randomBytes(12).toString('hex');
  let id: string;
  try {
    // Pull only when missing: a registry hiccup shouldn't skip the tests when the image is here.
    try {
      execFileSync(docker, ['image', 'inspect', IMAGE], { stdio: 'ignore' });
    } catch {
      execFileSync(docker, ['pull', '--quiet', IMAGE], { stdio: 'ignore' });
    }
    const expires = String(Date.now() + LIFETIME_MS);
    id = execFileSync(docker, ['run', '-d', '--rm', '--label', `${EXPIRES_LABEL}=${expires}`, '-e', `POSTGRES_PASSWORD=${password}`, '-p', '127.0.0.1::5432', IMAGE], { encoding: 'utf8' }).trim();
  } catch {
    return undefined;
  }
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    process.off('exit', stop);
    try {
      execFileSync(docker, ['rm', '-f', id], { stdio: 'ignore' });
    } catch {
      // already gone
    }
  };
  // A file whose afterAll never runs (a failed beforeAll, a timeout) still removes its container.
  process.once('exit', stop);
  const port = execFileSync(docker, ['port', id, '5432/tcp'], { encoding: 'utf8' }).trim().split('\n')[0]!.split(':').pop();
  const url = `postgres://postgres:${password}@127.0.0.1:${port}/postgres`;
  for (let i = 0; i < 60; i++) {
    const client = new pg.Client({ connectionString: url });
    try {
      await client.connect();
      await client.query('SELECT 1');
      await client.end();
      return { url, stop };
    } catch {
      await client.end().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  stop();
  return undefined;
}

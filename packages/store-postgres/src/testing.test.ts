// The test-server helper cleans up after runs that were killed: expired test containers go, others stay.
// Skipped when Docker or the image is not available.

import { execFileSync } from 'node:child_process';
import { DockerSandbox, findDocker } from '@cradleworks/adapter-local';
import { afterAll, describe, expect, it } from 'vitest';
import { EXPIRES_LABEL, removeExpiredTestContainers } from './testing.ts';

const docker = findDocker();
const ready = (await DockerSandbox.available(docker)) && (() => {
  try {
    execFileSync(docker, ['image', 'inspect', 'postgres:17-alpine'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const created: string[] = [];
// Created, never started: enough to be listed, and nothing runs.
const container = (expires: number) => {
  const id = execFileSync(docker, ['create', '--label', `${EXPIRES_LABEL}=${expires}`, 'postgres:17-alpine'], { encoding: 'utf8' }).trim();
  created.push(id);
  return id;
};
const exists = (id: string) => execFileSync(docker, ['ps', '-a', '-q', '--no-trunc', '--filter', `id=${id}`], { encoding: 'utf8' }).trim() !== '';
afterAll(() => {
  if (created.length > 0) execFileSync(docker, ['rm', '-f', ...created], { stdio: 'ignore' });
});

describe.skipIf(!ready)('removeExpiredTestContainers', () => {
  it('removes the test containers that have expired and keeps the ones still in use', () => {
    const now = Date.now();
    const expired = container(now - 1000);
    const live = container(now + 60 * 60 * 1000);
    // Another test file starting its server at the same time may remove it first, so no count.
    removeExpiredTestContainers(docker, now);
    expect(exists(expired)).toBe(false);
    expect(exists(live)).toBe(true);
  });
});

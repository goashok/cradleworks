// The base branch follows the repository's own default, for repositories whose default isn't main.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBareRepo, git } from '@cradleworks/contracts/fakes';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultBranch } from './cli.ts';

let dir: string | undefined;
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

describe('the default branch', () => {
  it('is the one the clone says the remote uses, master included, and unknown without a remote', async () => {
    dir = mkdtempSync(join(tmpdir(), 'cw-default-branch-'));
    const bare = join(dir, 'remote.git');
    await createBareRepo(bare, { 'README.md': '# Old app\n' });
    await git(['branch', '-m', 'main', 'master'], bare);
    await git(['symbolic-ref', 'HEAD', 'refs/heads/master'], bare);
    await git(['clone', '--quiet', bare, join(dir, 'clone')]);
    expect(await defaultBranch(join(dir, 'clone'))).toBe('master');
    await git(['init', '--quiet', join(dir, 'alone')]);
    expect(await defaultBranch(join(dir, 'alone'))).toBeUndefined();
  });
});

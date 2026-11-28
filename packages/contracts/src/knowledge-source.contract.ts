import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { KnowledgeRef, KnowledgeSource } from '@cradleworks/interfaces';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * A source holding, in its folder `pack.path`, a pack whose `pack.yaml` names it `demo`, with
 * `rules/a.md` reading "A rule.\n" at ref `v1` and "A rule, changed.\n" at ref `v2`, the default
 * branch at v2, and a file `outside.md` beside the folder that is not part of the pack.
 */
export interface KnowledgeSourceFixture {
  adapter: KnowledgeSource;
  pack: KnowledgeRef;
  cleanup(): Promise<void>;
}

export function describeKnowledgeSourceContract(name: string, setup: () => Promise<KnowledgeSourceFixture>): void {
  describe(`KnowledgeSource contract: ${name}`, () => {
    let f: KnowledgeSourceFixture;
    let scratch: string;
    beforeAll(async () => {
      f = await setup();
      scratch = mkdtempSync(join(tmpdir(), 'cw-knowledge-contract-'));
    });
    afterAll(async () => {
      rmSync(scratch, { recursive: true, force: true });
      await f?.cleanup();
    });

    it('resolves a ref to a commit, the same each time, and the default branch when none is given', async () => {
      const v1 = await f.adapter.resolve({ ...f.pack, ref: 'v1' });
      const v2 = await f.adapter.resolve({ ...f.pack, ref: 'v2' });
      expect(v1).not.toBe(v2);
      expect(await f.adapter.resolve({ ...f.pack, ref: 'v1' })).toBe(v1);
      const { ref: _ignored, ...noRef } = f.pack;
      expect(await f.adapter.resolve(noRef)).toBe(v2);
    });

    it("loads the pack's folder at a commit, and nothing outside it", async () => {
      const v1 = await f.adapter.resolve({ ...f.pack, ref: 'v1' });
      const pack = await f.adapter.loadPack(f.pack, v1);
      expect(pack.manifest.name).toBe('demo');
      expect(pack.files.find((x) => x.path === 'rules/a.md')?.content).toBe('A rule.\n');
      expect(pack.files.some((x) => x.path.endsWith('outside.md'))).toBe(false);
    });

    it('copies the folder at a commit into a new folder, and refuses one that exists', async () => {
      const v2 = await f.adapter.resolve({ ...f.pack, ref: 'v2' });
      const into = join(scratch, 'copy');
      await f.adapter.materialize(f.pack, v2, into);
      expect(readFileSync(join(into, 'rules', 'a.md'), 'utf8')).toBe('A rule, changed.\n');
      expect(existsSync(join(into, 'outside.md'))).toBe(false);
      await expect(f.adapter.materialize(f.pack, v2, into)).rejects.toThrow();
    });

    it('refuses a ref that does not exist', async () => {
      await expect(f.adapter.resolve({ ...f.pack, ref: 'no-such-ref' })).rejects.toThrow();
    });
  });
}

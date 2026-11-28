import { describe, expect, it } from 'vitest';
import { matchRules } from './context-pack.ts';

describe('context pack', () => {
  it('matches rule patterns against the base tree in pattern order, each file once', () => {
    const tree = ['README.md', '.factory/rules/b.md', '.factory/rules/a.md', 'docs/x.md', 'AGENTS.md'];
    expect(matchRules(tree, ['AGENTS.md', '.factory/rules/*.md', '**/*.md'])).toEqual(['AGENTS.md', '.factory/rules/a.md', '.factory/rules/b.md', 'README.md', 'docs/x.md']);
    expect(matchRules(tree, ['nothing/*.md'])).toEqual([]);
  });
});

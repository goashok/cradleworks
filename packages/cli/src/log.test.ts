import type { StoredEvent } from '@cradleworks/interfaces';
import { describe, expect, it } from 'vitest';
import { formatEvent } from './log.ts';

const ev = (type: string, payload: Record<string, unknown>) => ({ type, payload, at: '2026-11-28T21:43:16.000Z', seq: 1, runId: 'r1' }) as unknown as StoredEvent;

describe('the read line', () => {
  it('names the pack rules given in full apart from what was listed', () => {
    const text = formatEvent(ev('context_opened', { given: ['rule:org/rules/security.md'], offered: ['rule:node/rules/deps.md', 'repo:sample'], opened: [] }))!;
    expect(text).toContain('given in full rule:org/rules/security.md; opened none of rule:node/rules/deps.md, repo:sample');
  });

  it('prints an older line, with no given list, as before', () => {
    expect(formatEvent(ev('context_opened', { offered: ['rule:a.md'], opened: ['rule:a.md'] }))!).toContain('opened rule:a.md of rule:a.md');
  });
});

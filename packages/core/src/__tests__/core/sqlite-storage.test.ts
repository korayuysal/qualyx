import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { QualyxStorage, AmbiguousRunIdError } from '../../storage/sqlite.js';
import type { RunResult } from '../../types/index.js';

function makeRun(runId: string, startedAt = '2026-01-01T00:00:00.000Z'): RunResult {
  return {
    runId,
    startedAt,
    completedAt: startedAt,
    duration: 1,
    totalTests: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    results: [],
    environment: 'test',
  };
}

describe('QualyxStorage.getRun', () => {
  let dir: string;
  let storage: QualyxStorage;

  beforeEach(() => {
    dir = join(tmpdir(), `qualyx-sqlite-${randomUUID()}`);
    storage = new QualyxStorage(join(dir, 'h.db'));
  });

  afterEach(() => {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('finds a run by a unique prefix', () => {
    const id = randomUUID();
    storage.saveRun(makeRun(id));
    expect(storage.getRun(id.slice(0, 8))?.runId).toBe(id);
  });

  it('prefers an exact match over longer IDs that share the prefix', () => {
    storage.saveRun(makeRun('abc'));
    storage.saveRun(makeRun('abcdef', '2026-01-02T00:00:00.000Z'));
    expect(storage.getRun('abc')?.runId).toBe('abc');
  });

  it('throws AmbiguousRunIdError when a prefix matches several runs', () => {
    storage.saveRun(makeRun('aaaa1111-0000-4000-8000-000000000000'));
    storage.saveRun(makeRun('aaaa2222-0000-4000-8000-000000000000', '2026-01-02T00:00:00.000Z'));
    try {
      storage.getRun('aaaa');
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(AmbiguousRunIdError);
      const e = err as AmbiguousRunIdError;
      expect(e.matches).toHaveLength(2);
      expect(e.matches).toContain('aaaa1111-0000-4000-8000-000000000000');
      expect(e.matches).toContain('aaaa2222-0000-4000-8000-000000000000');
    }
  });

  it('returns null when nothing matches', () => {
    storage.saveRun(makeRun(randomUUID()));
    expect(storage.getRun('deadbeef')).toBeNull();
  });

  it('treats LIKE wildcards as literal characters', () => {
    storage.saveRun(makeRun(randomUUID()));
    expect(storage.getRun('%')).toBeNull();
    expect(storage.getRun('_')).toBeNull();
  });
});

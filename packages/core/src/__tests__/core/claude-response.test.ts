import { describe, it, expect } from 'vitest';
import { parseClaudeResponse } from '../../claude-runner.js';

describe('parseClaudeResponse', () => {
  it('finds the answer among other text', () => {
    const answer = { status: 'passed', steps: [{ step: 'Open', status: 'passed' }], validations: [] };
    const r = parseClaudeResponse(`I checked the page.\n${JSON.stringify(answer)}\nDone.`);
    expect(r.status).toBe('passed');
    expect(r.steps).toHaveLength(1);
  });

  it('fails when there is no JSON with a status', () => {
    expect(parseClaudeResponse('no json here').error).toMatch(/Could not parse/);
    expect(parseClaudeResponse('{"other": 1}').error).toMatch(/Could not parse/);
    expect(parseClaudeResponse('} "status" {').error).toMatch(/Could not parse/);
  });

  it('stays fast on a crafted answer that made the old regex backtrack', () => {
    const crafted = '{{'.repeat(50_000) + '"status"';
    const started = Date.now();
    expect(parseClaudeResponse(crafted).status).toBe('failed');
    expect(Date.now() - started).toBeLessThan(500);
  });
});

import { describe, it, expect } from 'vitest';
import { parseClaudeResponse, parseClaudeOutput } from '../../claude-runner.js';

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

describe('performance metrics', () => {
  const answer = (extra: Record<string, unknown>) =>
    JSON.stringify({ status: 'passed', steps: [], validations: [], ...extra });

  it('keeps the metrics the agent measured', () => {
    const performanceMetrics = {
      pageLoadTime: 1200,
      domContentLoaded: 800,
      firstContentfulPaint: 300,
      largestContentfulPaint: 1100,
      totalRequestCount: 45,
      totalTransferSize: 2048,
    };
    expect(parseClaudeResponse(answer({ performanceMetrics })).metrics).toEqual(performanceMetrics);
  });

  it('keeps only valid numbers on known keys', () => {
    // 1e400 is not valid to JSON.stringify (it gives null), so write the answer by hand.
    const raw =
      '{"status":"passed","steps":[],"validations":[],"performanceMetrics":' +
      '{"pageLoadTime":1200,"firstContentfulPaint":"300","largestContentfulPaint":-5,' +
      '"domContentLoaded":1e400,"totalRequestCount":0,"evil":1}}';
    expect(parseClaudeResponse(raw).metrics).toEqual({ pageLoadTime: 1200, totalRequestCount: 0 });
  });

  it('leaves metrics out when missing or not an object, without changing status', () => {
    expect(parseClaudeResponse(answer({})).metrics).toBeUndefined();
    for (const bad of [[1, 2], 'fast', 5, null, {}]) {
      const r = parseClaudeResponse(answer({ performanceMetrics: bad }));
      expect(r.metrics).toBeUndefined();
      expect(r.status).toBe('passed');
    }
  });

  it('keeps metrics from the claude envelope next to the cost', () => {
    const envelope = JSON.stringify({
      type: 'result',
      result: answer({ performanceMetrics: { pageLoadTime: 900 } }),
      total_cost_usd: 0.12,
    });
    const r = parseClaudeOutput(envelope);
    expect(r.metrics).toEqual({ pageLoadTime: 900 });
    expect(r.costUsd).toBe(0.12);
  });
});

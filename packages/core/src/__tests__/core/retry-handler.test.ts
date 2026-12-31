import { describe, it, expect } from 'vitest';
import { shouldRetry } from '../../retry-handler.js';

describe('shouldRetry', () => {
  it('retries a normal failure', () => {
    expect(shouldRetry({ status: 'failed', steps: [], validations: [] }, 0, 2)).toBe(true);
  });

  it('does not retry a budget stop', () => {
    expect(shouldRetry({ status: 'failed', steps: [], validations: [], budgetExceeded: true }, 0, 2)).toBe(false);
  });
});

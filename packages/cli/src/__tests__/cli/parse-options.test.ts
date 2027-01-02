import { describe, it, expect } from 'vitest';
import { InvalidArgumentError } from 'commander';
import { parsePositiveInt } from '../../cli/parse-options.js';

describe('parsePositiveInt', () => {
  it.each([
    ['1', 1],
    ['60000', 60000],
  ])('accepts %s', (value, expected) => {
    expect(parsePositiveInt(value)).toBe(expected);
  });

  it.each(['', 'abc', '0', '-1', '5s', '1.5'])('rejects %j', (value) => {
    expect(() => parsePositiveInt(value)).toThrow(InvalidArgumentError);
  });
});

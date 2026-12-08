import { describe, it, expect } from 'vitest';
import { markdownCell } from '../report.js';

describe('markdownCell', () => {
  it('escapes pipes and backslashes so a cell cannot end early', () => {
    expect(markdownCell('a | b')).toBe('a \\| b');
    // A trailing backslash must not swallow the escape of the next pipe.
    expect(markdownCell('path\\|x')).toBe('path\\\\\\|x');
  });

  it('keeps the cell on one line', () => {
    expect(markdownCell('  line one\n line two  ')).toBe('line one line two');
  });
});

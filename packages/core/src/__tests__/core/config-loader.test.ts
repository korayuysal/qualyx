import { describe, it, expect } from 'vitest';
import { parseConfigFromYaml } from '../../config-loader.js';

const yaml = `
organization:
  name: Org
apps:
  - name: shop
    url: https://shop.example.com
    rules:
      - id: leak
        name: Leak
        severity: high
        steps:
          - Type \${SECRET_FOR_TEST} into the search field
`;

describe('parseConfigFromYaml', () => {
  it('fills placeholders from the given environment', () => {
    const { config } = parseConfigFromYaml(yaml, { SECRET_FOR_TEST: 'abc' });
    expect(config.apps[0].rules[0].steps[0]).toBe('Type abc into the search field');
  });

  it('leaves placeholders as they are with an empty environment, and warns', () => {
    process.env.SECRET_FOR_TEST = 'postgres://user:pw@db/qualyx';
    try {
      const { config, warnings } = parseConfigFromYaml(yaml, {});
      expect(config.apps[0].rules[0].steps[0]).toBe('Type ${SECRET_FOR_TEST} into the search field');
      expect(warnings.join('\n')).toContain('SECRET_FOR_TEST');
    } finally {
      delete process.env.SECRET_FOR_TEST;
    }
  });
});

import { describe, it, expect } from 'vitest';
import {
  generateTestData,
  mailosaurEmailDomain,
  mentionsInbox,
  redactSecrets,
  resolveTestDataLocale,
} from '../../test-data.js';

const refDate = new Date('2026-12-06T10:00:00Z');

function ageOn(birthDate: string, on: Date): number {
  const b = new Date(`${birthDate}T00:00:00Z`);
  let age = on.getUTCFullYear() - b.getUTCFullYear();
  const beforeBirthday =
    on.getUTCMonth() < b.getUTCMonth() || (on.getUTCMonth() === b.getUTCMonth() && on.getUTCDate() < b.getUTCDate());
  return beforeBirthday ? age - 1 : age;
}

describe('generateTestData', () => {
  it('gives the same data for the same seed', () => {
    const a = generateTestData({ seed: 'run-1:rule-1', locale: 'cs', refDate });
    const b = generateTestData({ seed: 'run-1:rule-1', locale: 'cs', refDate });
    expect(a).toEqual(b);
  });

  it('gives different data for different seeds', () => {
    const a = generateTestData({ seed: 'run-1:rule-1', refDate });
    const b = generateTestData({ seed: 'run-2:rule-1', refDate });
    expect(a.customer.email).not.toBe(b.customer.email);
  });

  it('creates a customer, adults and children with sensible ages', () => {
    const data = generateTestData({ seed: 's', refDate, adults: 2, children: 1 });

    expect(data.adults).toHaveLength(2);
    expect(data.children).toHaveLength(1);
    expect(ageOn(data.customer.birthDate, refDate)).toBeGreaterThanOrEqual(25);
    for (const adult of data.adults) expect(ageOn(adult.birthDate, refDate)).toBeGreaterThanOrEqual(18);
    for (const child of data.children) expect(ageOn(child.birthDate, refDate)).toBeLessThanOrEqual(11);
  });

  it('gives every person a distinct email at the chosen domain', () => {
    const domain = mailosaurEmailDomain('abc123');
    const data = generateTestData({ seed: 's', refDate, emailDomain: domain });
    const emails = [data.customer, ...data.adults, ...data.children].map((p) => p.email);

    expect(new Set(emails).size).toBe(emails.length);
    for (const email of emails) expect(email).toMatch(/^[a-z0-9.]+@abc123\.mailosaur\.net$/);
  });

  it('defaults emails to example.com, which never reaches a real inbox', () => {
    expect(generateTestData({ seed: 's', refDate }).customer.email).toMatch(/@example\.com$/);
  });

  it('uses the site locale for the country', () => {
    const data = generateTestData({ seed: 's', locale: 'cs', refDate });
    expect(data.locale).toBe('cs');
    expect(data.customer.address.country).toBe('CZ');
    expect(data.customer.nationality).toBe('CZ');
  });

  it('gives passports that expire in the future and are marked as test numbers', () => {
    const data = generateTestData({ seed: 's', refDate });
    for (const p of [data.customer, ...data.adults, ...data.children]) {
      expect(p.passport.number).toMatch(/^QX\d{7}$/);
      expect(new Date(p.passport.expiryDate).getTime()).toBeGreaterThan(refDate.getTime());
    }
  });

  it('only offers published test cards, valid for three more years', () => {
    const data = generateTestData({ seed: 's', refDate });
    expect(data.cards.map((c) => c.number)).toEqual([
      '4242 4242 4242 4242',
      '4111 1111 1111 1111',
      '5555 5555 5555 4444',
    ]);
    for (const card of data.cards) expect(card.expiry).toBe('12/29');
  });
});

describe('resolveTestDataLocale', () => {
  it.each([
    ['cs', 'cs'],
    ['cs-CZ', 'cs'],
    ['de_AT', 'de-at'],
    ['en-GB', 'en-gb'],
    ['xx', 'en'],
    [undefined, 'en'],
  ])('maps %s to %s', (input, key) => {
    expect(resolveTestDataLocale(input).key).toBe(key);
  });
});

describe('resolveTestDataLocale with unknown keys', () => {
  it('falls back to English for names of built-in object properties', () => {
    for (const locale of ['constructor', '__proto__', 'toString']) {
      expect(resolveTestDataLocale(locale).key).toBe('en');
    }
  });
});

describe('card expiry', () => {
  it('uses UTC, so it does not depend on the server time zone', () => {
    const data = generateTestData({ seed: 's', refDate: new Date('2026-12-01T01:00:00Z') });
    expect(data.cards[0].expiry).toBe('12/29');
    expect(data.refDate).toBe('2026-12-01T01:00:00.000Z');
  });
});

describe('mentionsInbox', () => {
  it('spots steps that need app-sent email or SMS', () => {
    expect(mentionsInbox('Open the confirmation email and click the link')).toBe(true);
    expect(mentionsInbox('Enter the one-time code from the SMS')).toBe(true);
    expect(mentionsInbox('Search for flights to Prague and sort by price')).toBe(false);
  });
});

describe('redactSecrets', () => {
  it('removes the secret and its Basic auth form everywhere', () => {
    const secret = 'abcdef123456';
    const basic = Buffer.from(`${secret}:`).toString('base64');
    expect(redactSecrets({ a: [`x ${secret} y`], b: `Basic ${basic}` }, [secret])).toEqual({
      a: ['x [redacted] y'],
      b: 'Basic [redacted]',
    });
  });

  it('leaves values alone when there is no secret', () => {
    const value = { a: 'abc' };
    expect(redactSecrets(value, [''])).toBe(value);
  });
});

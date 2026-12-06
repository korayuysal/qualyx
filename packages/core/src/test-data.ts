import { createHash } from 'node:crypto';
import { allFakers, type Faker } from '@faker-js/faker';

export interface TestPerson {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  birthDate: string; // YYYY-MM-DD
  gender: 'female' | 'male';
  nationality: string; // ISO 3166-1 alpha-2
  passport: { number: string; expiryDate: string };
}

export interface TestAddress {
  street: string;
  city: string;
  postalCode: string;
  country: string; // ISO 3166-1 alpha-2
}

export interface TestPaymentCard {
  brand: string;
  number: string;
  expiry: string; // MM/YY
  cvc: string;
  holder: string;
}

export interface TestDataSet {
  seed: string;
  /** With the seed and locale, enough to generate the same data again. */
  refDate: string;
  locale: string;
  customer: TestPerson & { address: TestAddress; company?: string };
  /** Extra adults after the customer, in the order the agent should use them. */
  adults: TestPerson[];
  children: TestPerson[];
  /** Payment providers' published test cards. They never charge a real account. */
  cards: TestPaymentCard[];
}

export interface TestDataOptions {
  seed: string;
  /** Site language from the app config, e.g. "cs", "de", "en-GB". */
  locale?: string;
  /** Domain for generated emails, e.g. "<server>.mailosaur.net". Defaults to example.com. */
  emailDomain?: string;
  /** "Now" for ages and expiry dates; defaults to the current time. */
  refDate?: Date;
  adults?: number;
  children?: number;
}

const LOCALE_MAP: Record<string, { faker: string; country: string }> = {
  cs: { faker: 'cs_CZ', country: 'CZ' },
  sk: { faker: 'sk', country: 'SK' },
  pl: { faker: 'pl', country: 'PL' },
  de: { faker: 'de', country: 'DE' },
  'de-at': { faker: 'de_AT', country: 'AT' },
  'de-ch': { faker: 'de_CH', country: 'CH' },
  fr: { faker: 'fr', country: 'FR' },
  es: { faker: 'es', country: 'ES' },
  it: { faker: 'it', country: 'IT' },
  tr: { faker: 'tr', country: 'TR' },
  'en-gb': { faker: 'en_GB', country: 'GB' },
  en: { faker: 'en_US', country: 'US' },
};

// Published test cards: Stripe documents 4242… and 5555…; 4111… is the common sandbox Visa
// (Braintree, Authorize.net, Adyen-style sandboxes). Live payment systems decline all of them.
const TEST_CARDS: Array<Omit<TestPaymentCard, 'expiry' | 'holder'>> = [
  { brand: 'Visa', number: '4242 4242 4242 4242', cvc: '123' },
  { brand: 'Visa', number: '4111 1111 1111 1111', cvc: '123' },
  { brand: 'Mastercard', number: '5555 5555 5555 4444', cvc: '123' },
];

export function resolveTestDataLocale(locale?: string): { key: string; faker: string; country: string } {
  const normalized = (locale ?? 'en').trim().toLowerCase().replace('_', '-');
  const lookup = (k: string) => (Object.hasOwn(LOCALE_MAP, k) ? LOCALE_MAP[k] : undefined);
  const match = lookup(normalized) ?? lookup(normalized.split('-')[0]) ?? LOCALE_MAP.en;
  const key = Object.keys(LOCALE_MAP).find((k) => LOCALE_MAP[k] === match) ?? 'en';
  return { key, ...match };
}

function seedNumber(seed: string): number {
  return createHash('sha256').update(seed).digest().readUInt32BE(0);
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function slug(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

function person(
  f: Faker,
  country: string,
  emailDomain: string,
  refDate: Date,
  age: { min: number; max: number },
  index: number,
): TestPerson {
  const sex = f.helpers.arrayElement(['female', 'male'] as const);
  const firstName = f.person.firstName(sex);
  const lastName = f.person.lastName(sex);
  const tag = f.string.alphanumeric({ length: 6, casing: 'lower' });
  const expiry = new Date(refDate);
  expiry.setUTCFullYear(expiry.getUTCFullYear() + f.number.int({ min: 3, max: 9 }));
  return {
    firstName,
    lastName,
    email: `${slug(firstName)}.${slug(lastName)}.${tag}${index}@${emailDomain}`.replace(/^\./, ''),
    phone: f.phone.number({ style: 'international' }),
    birthDate: isoDate(f.date.birthdate({ mode: 'age', min: age.min, max: age.max, refDate })),
    gender: sex,
    nationality: country,
    passport: { number: `QX${f.string.numeric(7)}`, expiryDate: isoDate(expiry) },
  };
}

/**
 * Generate fake customer and traveler data for checkout and booking tests.
 * The same seed and refDate always give the same data, so a failed run can be reproduced.
 */
export function generateTestData(options: TestDataOptions): TestDataSet {
  const { key, faker: fakerKey, country } = resolveTestDataLocale(options.locale);
  const f = (allFakers as Record<string, Faker>)[fakerKey];
  f.seed(seedNumber(options.seed));
  const refDate = options.refDate ?? new Date();
  const emailDomain = options.emailDomain ?? 'example.com';
  let index = 0;

  const customer = {
    ...person(f, country, emailDomain, refDate, { min: 25, max: 60 }, index++),
    address: {
      street: f.location.streetAddress(),
      city: f.location.city(),
      postalCode: f.location.zipCode(),
      country,
    },
  };

  const adults = Array.from({ length: options.adults ?? 3 }, () =>
    person(f, country, emailDomain, refDate, { min: 18, max: 75 }, index++),
  );
  const children = Array.from({ length: options.children ?? 2 }, () =>
    person(f, country, emailDomain, refDate, { min: 2, max: 11 }, index++),
  );

  const cardExpiry = new Date(refDate);
  cardExpiry.setUTCFullYear(cardExpiry.getUTCFullYear() + 3);
  const expiry = `${String(cardExpiry.getUTCMonth() + 1).padStart(2, '0')}/${String(cardExpiry.getUTCFullYear()).slice(-2)}`;
  const holder = `${customer.firstName} ${customer.lastName}`;

  return {
    seed: options.seed,
    refDate: refDate.toISOString(),
    locale: key,
    customer,
    adults,
    children,
    cards: TEST_CARDS.map((c) => ({ ...c, expiry, holder })),
  };
}

/** Email domain of a Mailosaur server: any address at it lands in that server's inbox. */
export function mailosaurEmailDomain(serverId: string): string {
  return `${serverId}.mailosaur.net`;
}

const INBOX_HINT = /\b(e-?mails?|inbox|otp|one[- ]time (code|password)|verification (code|link)|confirmation (code|link)|magic link|sms|text message)\b/i;

/** Whether a scenario's text says it needs to read app-sent email or SMS. */
export function mentionsInbox(text: string): boolean {
  return INBOX_HINT.test(text);
}

/**
 * Replace every occurrence of the secrets (and their HTTP Basic auth form "base64(secret:)")
 * in a JSON-like value, so an agent that echoed a command cannot leak them into results.
 */
export function redactSecrets<T>(value: T, secrets: string[]): T {
  const needles = secrets
    .filter((s) => s.length >= 6)
    .flatMap((s) => [s, Buffer.from(`${s}:`).toString('base64')]);
  if (needles.length === 0 || value === undefined) return value;
  let json = JSON.stringify(value);
  for (const needle of needles) json = json.split(needle).join('[redacted]');
  return JSON.parse(json) as T;
}

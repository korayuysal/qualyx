import { HttpUrlSchema, QualyxConfigSchema, type MailosaurIntegrationConfig, type QualyxConfig } from './types/index.js';
import { deriveScenarioName } from './scenario-synth.js';
import type { NotifyPolicy, StoredIntegrationType } from './integrations/dispatcher.js';

export interface ParsedNaturalSchedule {
  cronExpression: string;
  humanLabel: string;
}

export interface CompiledQaFlow {
  name: string;
  url: string | null;
  severity: 'critical' | 'high' | 'medium' | 'low';
  steps: string[];
  validations: string[];
  schedule: ParsedNaturalSchedule | null;
  notificationChannels: StoredIntegrationType[];
  notifyOn: NotifyPolicy;
  /** Suggested when the brief describes filling in people's details (checkout, booking, sign-up). */
  testDataEnabled: boolean;
  prompt: string;
  summary: string;
}

/**
 * Time for one test of a flow made in the app. An agent walking a real site through several pages needs minutes;
 * the CLI default (30 s) failed every such run. Retries included, it stays inside the 60-minute run limit.
 */
export const FLOW_TEST_TIMEOUT_MS = 15 * 60 * 1000;

const TEST_DATA_HINT =
  /\b(check ?out|purchase|buy(ing)?|add(s|ed)? to (the )?(cart|basket)|place (an |the )?order|book(ing)? (a|an|the|\d+)|reserv(e|ation)|travell?ers?|passengers?|payment|sign ?up|register (a|an|new|for)|registration)\b/i;

/** Whether a brief describes steps that need personal details filled in. */
export function briefNeedsTestData(brief: string): boolean {
  return TEST_DATA_HINT.test(brief);
}

const VALID_MINUTE_DIVISORS = new Set([1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30, 60]);
const VALID_HOUR_DIVISORS = new Set([1, 2, 3, 4, 6, 8, 12, 24]);

const WEEKDAY_MAP: Record<string, { num: number; label: string }> = {
  sunday: { num: 0, label: 'Sunday' },
  sun: { num: 0, label: 'Sunday' },
  monday: { num: 1, label: 'Monday' },
  mon: { num: 1, label: 'Monday' },
  tuesday: { num: 2, label: 'Tuesday' },
  tue: { num: 2, label: 'Tuesday' },
  wednesday: { num: 3, label: 'Wednesday' },
  wed: { num: 3, label: 'Wednesday' },
  thursday: { num: 4, label: 'Thursday' },
  thu: { num: 4, label: 'Thursday' },
  friday: { num: 5, label: 'Friday' },
  fri: { num: 5, label: 'Friday' },
  saturday: { num: 6, label: 'Saturday' },
  sat: { num: 6, label: 'Saturday' },
};

function parseTimeOfDay(text: string): { hour: number; minute: number; formatted: string } | null {
  if (/\b(?:at\s+)?midnight\b/i.test(text)) {
    return { hour: 0, minute: 0, formatted: '00:00' };
  }
  if (/\b(?:at\s+)?noon\b/i.test(text)) {
    return { hour: 12, minute: 0, formatted: '12:00' };
  }
  // Require either ":MM", "am"/"pm", or "o'clock" so phrases like "at 5 items" never match a time
  const m = text.match(/\bat\s+(\d{1,2})(?::(\d{2})\s*(am|pm)?|\s*(am|pm)|\s+o'clock)\b/i);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = m[2] ? Number(m[2]) : 0;
  const meridiem = (m[3] || m[4])?.toLowerCase();

  if (minute < 0 || minute > 59) return null;
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    if (meridiem === 'pm' && hour < 12) hour += 12;
    if (meridiem === 'am' && hour === 12) hour = 0;
  } else if (hour < 0 || hour > 23) {
    return null;
  }

  const formatted = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  return { hour, minute, formatted };
}

/**
 * Parse natural-language schedule phrases (or raw 5-field cron) into a valid cron expression.
 * Rejects intervals that cannot be represented faithfully in standard 5-field cron (e.g. 45m, 90m, 5h).
 */
export function parseNaturalSchedule(input: string): ParsedNaturalSchedule | null {
  const text = input.trim();
  if (!text) return null;

  // Raw 5-field cron expression explicitly provided
  const rawCron = text.match(
    /(?:^|\s)((?:\*\/\d+|\d+|\*|\d+-\d+|\d+(?:,\d+)+)\s+(?:\*\/\d+|\d+|\*|\d+-\d+)\s+(?:\*\/\d+|\d+|\*)\s+(?:\*\/\d+|\d+|\*)\s+(?:\*\/\d+|\d+|\*|\d+-\d+|\d+(?:,\d+)+))(?:\s|$)/,
  );
  if (rawCron) {
    const expr = rawCron[1].trim();
    if (expr.split(/\s+/).length === 5) {
      return { cronExpression: expr, humanLabel: `Custom schedule (${expr})` };
    }
  }

  const lower = text.toLowerCase();

  // Every N minutes — allow only exact divisors of 60 (or 60 -> hourly)
  const everyMin = lower.match(/\bevery\s+(\d{1,3})\s*(?:min|mins|minute|minutes)\b/);
  if (everyMin) {
    const n = Number(everyMin[1]);
    if (!VALID_MINUTE_DIVISORS.has(n)) return null;
    if (n === 1) return { cronExpression: '* * * * *', humanLabel: 'Every minute' };
    if (n === 60) return { cronExpression: '0 * * * *', humanLabel: 'Every hour' };
    return { cronExpression: `*/${n} * * * *`, humanLabel: `Every ${n} minutes` };
  }

  // Every minute
  if (/\bevery\s+minute\b/.test(lower)) {
    return { cronExpression: '* * * * *', humanLabel: 'Every minute' };
  }

  // Every N hours — allow only exact divisors of 24 (or 24 -> daily)
  const everyHours = lower.match(/\bevery\s+(\d{1,2})\s*(?:hr|hrs|hour|hours)\b/);
  if (everyHours) {
    const n = Number(everyHours[1]);
    if (!VALID_HOUR_DIVISORS.has(n)) return null;
    if (n === 1) return { cronExpression: '0 * * * *', humanLabel: 'Every hour' };
    if (n === 24) return { cronExpression: '0 0 * * *', humanLabel: 'Daily at 00:00' };
    return { cronExpression: `0 */${n} * * *`, humanLabel: `Every ${n} hours` };
  }

  // Hourly / every hour
  if (/\b(?:hourly|every\s+hour)\b/.test(lower)) {
    return { cronExpression: '0 * * * *', humanLabel: 'Every hour' };
  }

  const time = parseTimeOfDay(lower);

  // Specific weekday (e.g. "every Monday at 10am", "on Fridays at 17:00")
  const weekdayMatch = lower.match(
    /\b(?:every|on)\s+(sunday|sun|monday|mon|tuesday|tue|wednesday|wed|thursday|thu|friday|fri|saturday|sat)s?\b/,
  );
  if (weekdayMatch) {
    const day = WEEKDAY_MAP[weekdayMatch[1]];
    const h = time?.hour ?? 9;
    const m = time?.minute ?? 0;
    const f = time?.formatted ?? '09:00';
    return {
      cronExpression: `${m} ${h} * * ${day.num}`,
      humanLabel: `Every ${day.label} at ${f}`,
    };
  }

  // Weekdays / business days / workdays
  if (/\b(?:every\s+weekday|weekdays|business\s+days|workdays|mon(?:day)?\s*(?:-|to)\s*fri(?:day)?)\b/.test(lower)) {
    const h = time?.hour ?? 9;
    const m = time?.minute ?? 0;
    const f = time?.formatted ?? '09:00';
    return {
      cronExpression: `${m} ${h} * * 1-5`,
      humanLabel: `Weekdays at ${f}`,
    };
  }

  // Weekends
  if (/\b(?:every\s+weekend|weekends)\b/.test(lower)) {
    const h = time?.hour ?? 10;
    const m = time?.minute ?? 0;
    const f = time?.formatted ?? '10:00';
    return {
      cronExpression: `${m} ${h} * * 0,6`,
      humanLabel: `Weekends at ${f}`,
    };
  }

  // Twice a day
  if (/\btwice\s+(?:a\s+day|daily)\b/.test(lower)) {
    return { cronExpression: '0 9,18 * * *', humanLabel: 'Twice daily (09:00 & 18:00)' };
  }

  // Explicit midnight
  if (/\bmidnight\b/.test(lower)) {
    return { cronExpression: '0 0 * * *', humanLabel: 'Daily at 00:00' };
  }

  // Nightly
  if (/\b(?:nightly|every\s+night)\b/.test(lower)) {
    const h = time?.hour ?? 2;
    const m = time?.minute ?? 0;
    const f = time?.formatted ?? '02:00';
    return { cronExpression: `${m} ${h} * * *`, humanLabel: `Nightly at ${f}` };
  }

  // Every morning / daily / every day
  if (/\b(?:daily|every\s+day|every\s+morning|each\s+morning)\b/.test(lower)) {
    const h = time?.hour ?? 9;
    const m = time?.minute ?? 0;
    const f = time?.formatted ?? '09:00';
    return { cronExpression: `${m} ${h} * * *`, humanLabel: `Daily at ${f}` };
  }

  // Weekly
  if (/\b(?:weekly|every\s+week)\b/.test(lower)) {
    const h = time?.hour ?? 9;
    const m = time?.minute ?? 0;
    const f = time?.formatted ?? '09:00';
    return { cronExpression: `${m} ${h} * * 1`, humanLabel: `Weekly (Monday at ${f})` };
  }

  // Explicit "at HH:MM" without period implies daily when schedule intent is present
  if (time && /\b(?:run|test|check|schedule)\b/.test(lower)) {
    return {
      cronExpression: `${time.minute} ${time.hour} * * *`,
      humanLabel: `Daily at ${time.formatted}`,
    };
  }

  return null;
}

function trimTrailingPunctuation(raw: string): string {
  let end = raw.length;
  while (end > 0 && '.,;:!?'.includes(raw[end - 1])) {
    end--;
  }
  return raw.slice(0, end);
}

/**
 * Extract target http(s) URL from a plain-English QA description.
 * Explicitly skips email addresses like qa@acme.io.
 */
export function extractUrlFromBrief(brief: string): string | null {
  const fullUrl = brief.match(/https?:\/\/[^\s,;)>"']+/i);
  if (fullUrl) {
    return trimTrailingPunctuation(fullUrl[0]);
  }
  // Remove email-like tokens before checking for bare domains (linear-time, no regex backtracking)
  const withoutEmails = brief
    .split(/\s+/)
    .filter((tok) => !tok.includes('@'))
    .join(' ');
  const bareDomain = withoutEmails.match(
    /\b((?:[a-z0-9-]+\.)+(?:com|io|dev|app|net|org|co|ai|eu|cz|de|uk|cloud)(?:\/[^\s,;)>"']*)?)\b/i,
  );
  if (bareDomain) {
    return `https://${trimTrailingPunctuation(bareDomain[1])}`;
  }
  return null;
}

/**
 * Detect requested notification channels from natural language while avoiding
 * false positives like "enter email and password" or "check the teams page".
 */
export function detectNotificationChannels(brief: string): StoredIntegrationType[] {
  const lower = brief.toLowerCase();
  const found = new Set<StoredIntegrationType>();

  // Extract notification-oriented portion(s) of the brief
  const notifContextRegex =
    /\b(?:alert|notify|send\s+(?:a\s+|an\s+|the\s+|daily\s+|full\s+)?(?:report|alerts?|notifications?|results?|message)?|ping|report\s+(?:to|via|on|in)|post\s+(?:to|in))\b[\s\S]{0,160}/gi;
  const notifChunks = lower.match(notifContextRegex) ?? [];
  const notifScope = notifChunks.join(' ');

  // Unambiguous chat/alert platforms match anywhere in the brief
  if (/\bslack\b/.test(lower)) found.add('slack');
  if (/\b(?:ms\s*teams|microsoft\s*teams)\b/.test(lower)) found.add('teams');
  if (/\btelegram\b/.test(lower)) found.add('telegram');
  if (/\b(?:sms|twilio|text\s+message|phone\s+alert)\b/.test(lower)) found.add('sms');
  if (/\bwebhook\b/.test(lower)) found.add('webhook');

  // Ambiguous words ("teams", "email", "mail", "tg") require notification verb context
  if (notifScope) {
    if (/\bteams\b/.test(notifScope)) found.add('teams');
    if (/\btg\b/.test(notifScope)) found.add('telegram');
    if (/\b(?:e-?mail|mail\s+me|smtp|inbox)\b/.test(notifScope)) found.add('email');
  } else if (/\b(?:via|on|by)\s+e-?mail\b/.test(lower)) {
    found.add('email');
  }

  return Array.from(found);
}

/**
 * Detect notification trigger policy (always vs failure vs success).
 */
export function detectNotifyPolicy(brief: string): NotifyPolicy {
  const lower = brief.toLowerCase();
  if (
    /\b(?:always\s+(?:notify|alert|send)|every\s+run|every\s+time|send\s+(?:a\s+)?(?:daily\s+|full\s+)?report|even\s+when\s+it\s+passes|on\s+pass\s+and\s+fail)\b/.test(
      lower,
    )
  ) {
    return 'always';
  }
  // Guard against negations such as "not when it passes" or "only on failure"
  const hasNegatedSuccess = /\bnot\s+(?:on\s+success|when\s+it\s+passes)\b/.test(lower);
  if (!hasNegatedSuccess && /\b(?:only\s+(?:on\s+)?success|(?:only\s+)?when\s+it\s+passes)\b/.test(lower)) {
    return 'success';
  }
  return 'failure';
}

function inferSeverity(brief: string): 'critical' | 'high' | 'medium' | 'low' {
  const lower = brief.toLowerCase();
  if (/\b(?:checkout|payment|stripe|billing|login|sign\s*in|auth|oauth|production|critical|order|purchase)\b/.test(lower)) {
    return 'critical';
  }
  if (/\b(?:signup|register|onboarding|search|cart|booking|dashboard|api|high)\b/.test(lower)) {
    return 'high';
  }
  if (/\b(?:cosmetic|typo|footer|blog|low\s+priority)\b/.test(lower)) {
    return 'low';
  }
  return 'medium';
}

const EXPLICIT_CHANNEL_WORD = /\b(?:slack|teams|telegram|e-?mail|sms|webhook|twilio)\b/;
const VALIDATION_VERB = /\b(?:verify|check|ensure|confirm|make\s+sure|assert|expect|validate)\b/;

function isNotificationOnlyClause(clause: string): boolean {
  const lower = clause.toLowerCase().trim();
  if (VALIDATION_VERB.test(lower)) return false;
  return /^(?:and\s+)?(?:notify|alert|send|report|post|ping|message)\b/.test(lower) &&
    EXPLICIT_CHANNEL_WORD.test(lower);
}

function isValidationClause(clause: string): boolean {
  const lower = clause.toLowerCase().trim();
  return /^(?:and\s+)?(?:verify|check|ensure|confirm|make\s+sure|assert|expect|validate)\b/.test(lower) ||
    /\b(?:should\s+(?:be|show|display|load|work|match|contain|not)|must\s+(?:be|show|display|load|contain|not)|zero\s+console\s+errors|no\s+(?:js|javascript|console)\s+errors)\b/.test(lower);
}

function cleanClause(raw: string): string {
  return raw
    .replace(/^[-*•\d.)\s]+/, '')
    .replace(/^(?:then|and\s+then|next|after\s+that|finally|and)\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function capitalize(s: string): string {
  return s.length === 0 ? s : s[0].toUpperCase() + s.slice(1);
}

function stripTrailingNotificationClause(cleaned: string): string {
  const lower = cleaned.toLowerCase();
  const channelKeywords = ['slack', 'teams', 'telegram', 'email', 'e-mail', 'sms', 'webhook'];
  if (!channelKeywords.some((kw) => lower.includes(kw))) {
    return cleaned;
  }
  const triggers = [
    ', and notify ',
    ' and notify ',
    ', notify ',
    ', and alert ',
    ' and alert ',
    ', alert ',
    ', and send ',
    ' and send ',
    ', send ',
    ', and ping ',
    ' and ping ',
    ', and report ',
    ' and report ',
  ];
  let cutIdx = -1;
  for (const trig of triggers) {
    const idx = lower.indexOf(trig);
    if (idx > 0 && (cutIdx === -1 || idx < cutIdx)) {
      const tail = lower.slice(idx);
      if (channelKeywords.some((kw) => tail.includes(kw)) && !VALIDATION_VERB.test(tail)) {
        cutIdx = idx;
      }
    }
  }
  return cutIdx > 0 ? cleaned.slice(0, cutIdx).trim() : cleaned;
}

/**
 * Compile a plain-English human or AI agent QA description into a complete,
 * structured, executable QA Flow (target URL, steps, validations, schedule, channels).
 */
export function compileQaBriefToFlow(input: {
  brief: string;
  url?: string;
  name?: string;
}): CompiledQaFlow {
  const brief = input.brief.trim();
  const url = input.url?.trim() || extractUrlFromBrief(brief);
  const schedule = parseNaturalSchedule(brief);
  const notificationChannels = detectNotificationChannels(brief);
  const notifyOn = detectNotifyPolicy(brief);
  const severity = inferSeverity(brief);

  const lines = brief
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const rawClauses: string[] = [];
  if (lines.length >= 2) {
    for (const line of lines) {
      if (/^(?:steps|validations|acceptance criteria|notifications|schedule):$/i.test(line.replace(/\s+/g, ' '))) {
        continue;
      }
      rawClauses.push(line);
    }
  } else {
    const urlPlaceholder = '__URL_TOKEN__';
    const normalizedSingle = (url ? brief.replace(url, urlPlaceholder) : brief).replace(/\s+/g, ' ');
    const segments = normalizedSingle
      .split(/(?:; ?|\. | then |, (?=(?:click|open|enter|fill|type|select|submit|add|go to|navigate|verify|check|ensure|make sure|confirm|assert|notify|alert|send)\b))/i)
      .map((s) => (url ? s.replaceAll(urlPlaceholder, url) : s).trim())
      .filter(Boolean);
    rawClauses.push(...segments);
  }

  const steps: string[] = [];
  const validations: string[] = [];

  for (const raw of rawClauses) {
    let text = raw;
    const colonIdx = text.indexOf(': ');
    if (colonIdx > 0 && colonIdx < 110 && !/^https?:/i.test(text.slice(colonIdx - 5, colonIdx + 2))) {
      const prefix = text.slice(0, colonIdx);
      const rest = text.slice(colonIdx + 2);
      if (/\b(?:test|verify|check|every|daily|weekly|hourly|http)\b/i.test(prefix) && rest.length > 8) {
        text = rest;
      }
    }

    const cleaned = cleanClause(text);
    if (!cleaned || cleaned.length < 3) continue;
    if (isNotificationOnlyClause(cleaned)) continue;

    const withoutNotif = stripTrailingNotificationClause(cleaned);
    if (!withoutNotif) continue;

    if (isValidationClause(withoutNotif)) {
      validations.push(capitalize(withoutNotif));
    } else {
      steps.push(capitalize(withoutNotif));
    }
  }

  if (steps.length === 0) {
    steps.push(url ? `Open ${url} and execute the requested user journey` : capitalize(brief));
  } else if (url && !steps[0].includes(url) && !/\b(?:open|navigate|visit|go\s+to)\b/i.test(steps[0])) {
    steps.unshift(`Navigate to ${url} and wait for the page to finish loading`);
  }

  if (validations.length === 0) {
    validations.push('Target user flow completes without errors');
  }
  if (!validations.some((v) => /console|javascript|runtime/i.test(v))) {
    validations.push('Zero uncaught JavaScript console errors on the page');
  }

  const derivedName = input.name?.trim() || deriveScenarioName(steps[0] || brief, url || 'https://app.local');

  const promptParts = [
    brief,
    '',
    'Structured Steps:',
    ...steps.map((s, i) => `${i + 1}. ${s}`),
    '',
    'Acceptance Validations:',
    ...validations.map((v) => `- ${v}`),
  ];

  const summaryBits = [
    `${steps.length} step${steps.length === 1 ? '' : 's'}`,
    `${validations.length} validation${validations.length === 1 ? '' : 's'}`,
  ];
  if (schedule) summaryBits.push(`scheduled ${schedule.humanLabel.toLowerCase()}`);
  if (notificationChannels.length > 0) {
    summaryBits.push(`notifies ${notificationChannels.join(', ')} (${notifyOn})`);
  }

  return {
    name: derivedName,
    url,
    severity,
    steps,
    validations,
    schedule,
    notificationChannels,
    notifyOn,
    testDataEnabled: briefNeedsTestData(brief),
    prompt: promptParts.join('\n'),
    summary: summaryBits.join(' · '),
  };
}

/**
 * Convert a compiled or stored flow scenario directly into an executable QualyxConfig
 * while preserving both structured steps AND any free-form prompt context edits.
 */
export function configFromFlow(input: {
  scenarioId: string;
  name: string;
  url: string;
  prompt: string;
  severity?: 'critical' | 'high' | 'medium' | 'low';
  steps?: string[] | null;
  validations?: string[] | null;
  testDataEnabled?: boolean;
  paymentTestMode?: boolean;
  mailosaur?: MailosaurIntegrationConfig;
}): QualyxConfig {
  const safeUrl = HttpUrlSchema.parse(input.url);
  const structuredSteps = input.steps && input.steps.length > 0 ? [...input.steps] : [];
  const trimmedPrompt = input.prompt.trim();

  // Preserve custom prompt edits alongside structured steps when prompt adds context
  let finalSteps: string[];
  if (structuredSteps.length === 0) {
    finalSteps = [trimmedPrompt];
  } else if (trimmedPrompt && !trimmedPrompt.includes('Structured Steps:')) {
    finalSteps = [`Context & Goal: ${trimmedPrompt}`, ...structuredSteps];
  } else {
    finalSteps = structuredSteps;
  }

  const validations = input.validations && input.validations.length > 0 ? input.validations : undefined;

  return QualyxConfigSchema.parse({
    organization: { name: input.name, defaults: { timeout: FLOW_TEST_TIMEOUT_MS } },
    apps: [
      {
        name: input.name,
        url: safeUrl,
        payment_test_mode: input.paymentTestMode === true,
        screenshots: {
          on_failure: true,
          on_success: true,
          each_step: false,
        },
        rules: [
          {
            id: input.scenarioId,
            name: input.name,
            severity: input.severity ?? 'medium',
            steps: finalSteps,
            validations,
            generate_test_data: input.testDataEnabled === true,
          },
        ],
      },
    ],
    ...(input.mailosaur ? { integrations: { mailosaur: input.mailosaur } } : {}),
  });
}

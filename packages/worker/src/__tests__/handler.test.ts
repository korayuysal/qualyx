import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  detectImageExtension,
  isValidUuid,
  persistScreenshot,
} from '../handler.js';

// Minimal valid 1x1 PNG header + bytes
const VALID_PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c6360000000020001e221bc330000000049454e44ae426082',
  'hex',
);

describe('Worker Handler Helpers (Screenshots & UUID Validation)', () => {
  let runDir: string;
  let tempDir: string;

  beforeEach(() => {
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qualyx-worker-run-'));
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qualyx-worker-tmp-'));
  });

  afterEach(() => {
    fs.rmSync(runDir, { recursive: true, force: true });
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('validates UUIDs strictly', () => {
    expect(isValidUuid('28134fca-235c-4842-8f37-8e004c0ceed1')).toBe(true);
    expect(isValidUuid('not-a-uuid')).toBe(false);
    expect(isValidUuid('')).toBe(false);
    expect(isValidUuid(12345)).toBe(false);
  });

  it('detects PNG, JPEG, and WebP magic bytes and rejects plain text', () => {
    expect(detectImageExtension(VALID_PNG_BYTES)).toBe('png');
    expect(detectImageExtension(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe('jpg');
    expect(detectImageExtension(Buffer.from('RIFF1234WEBPxxxx'))).toBe('webp');
    expect(detectImageExtension(Buffer.from('DATABASE_URL=postgres://secret'))).toBeNull();
  });

  it('persists valid base64 PNG screenshots and rejects arbitrary plain-text strings', () => {
    const saved = persistScreenshot(
      `data:image/png;base64,${VALID_PNG_BYTES.toString('base64')}`,
      runDir,
      'checkout-rule',
    );
    expect(saved).toMatch(/^checkout-rule-\d+\.png$/);
    expect(fs.existsSync(path.join(runDir, saved!))).toBe(true);

    // Non-image base64 / plain English sentence must NOT be written as a fake .png
    const fakeShot = persistScreenshot(
      'This is a long error message with more than sixty four ASCII letters and spaces only',
      runDir,
      'bad-rule',
    );
    expect(fakeShot).toBeNull();
  });

  it('copies valid temp image files while rejecting paths outside allowed temp directories', () => {
    const allowedFile = path.join(tempDir, 'capture.png');
    fs.writeFileSync(allowedFile, VALID_PNG_BYTES);

    const copied = persistScreenshot(allowedFile, runDir, 'rule-1', [tempDir, runDir]);
    expect(copied).toBe('capture.png');
    expect(fs.existsSync(path.join(runDir, 'capture.png'))).toBe(true);

    // Path outside allowedDirs (e.g., /etc/hosts) must be rejected
    const blocked = persistScreenshot('/etc/hosts', runDir, 'rule-1', [tempDir, runDir]);
    expect(blocked).toBeNull();
  });
});

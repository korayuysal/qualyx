import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// deploy/scripts/backup.sh and restore.sh, run like the backup container runs them, with stub pg_dump, pg_restore,
// rclone and wget first on PATH. openssl is the real one, so encryption is checked end to end.
const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../deploy/scripts');
const DUMP = 'PGDMP fake dump with secret rows\n';
const PASSPHRASE = 'correct horse battery staple';

// Each stub appends "<name> <args>" to $STUB_LOG and fails when STUB_FAIL names it.
const STUBS: Record<string, string> = {
  pg_dump: `
while [ $# -gt 0 ]; do [ "$1" = -f ] && out=$2; shift; done
printf '%s' "$STUB_DUMP" > "$out"`,
  pg_restore: `
for last; do :; done
cp "$last" "$STUB_RESTORED"`,
  wget: '',
  // A bucket on disk: ":s3:<bucket>/<key>" is $STUB_S3/<bucket>/<key>.
  rclone: `
echo "rclone env endpoint=$RCLONE_S3_ENDPOINT provider=$RCLONE_S3_PROVIDER key=$RCLONE_S3_ACCESS_KEY_ID" >> "$STUB_LOG"
local_path() { case "$1" in :s3:*) echo "$STUB_S3/\${1#:s3:}" ;; *) echo "$1" ;; esac; }
case "$1" in
  copyto) mkdir -p "$(dirname "$(local_path "$3")")"; cp "$(local_path "$2")" "$(local_path "$3")" ;;
  lsf) for a; do dir=$a; done; ls "$(local_path "$dir")" ;;
esac`,
};

let tmp: string;
let backups: string;
let log: string;

function stubBin() {
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  for (const [name, body] of Object.entries(STUBS)) {
    const script = `#!/bin/sh\necho "${name} $*" >> "$STUB_LOG"\n[ "$STUB_FAIL" = ${name} ] && exit 3\n${body}\nexit 0\n`;
    fs.writeFileSync(path.join(bin, name), script, { mode: 0o755 });
  }
  return bin;
}

const S3 = {
  S3_ENDPOINT: 'https://account.r2.cloudflarestorage.com',
  S3_BUCKET: 'qualyx-backups',
  S3_ACCESS_KEY_ID: 'key-id',
  S3_SECRET_ACCESS_KEY: 'key-secret',
};

function run(script: 'backup.sh' | 'restore.sh', env: Record<string, string> = {}, args: string[] = []) {
  const result = spawnSync('sh', [path.join(SCRIPTS, script), ...args], {
    encoding: 'utf8',
    env: {
      PATH: `${path.join(tmp, 'bin')}:${process.env.PATH}`,
      HOME: tmp,
      TMPDIR: tmp,
      PGDATABASE: 'qualyx',
      BACKUP_DIR: backups,
      BACKUP_PASSPHRASE: PASSPHRASE,
      STUB_LOG: log,
      STUB_DUMP: DUMP,
      STUB_S3: path.join(tmp, 's3'),
      STUB_RESTORED: path.join(tmp, 'restored.dump'),
      ...env,
    },
  });
  return { status: result.status, out: result.stdout + result.stderr };
}

const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
const backupFiles = () => fs.readdirSync(backups).filter((f) => f.startsWith('qualyx-'));
const restored = () => fs.readFileSync(path.join(tmp, 'restored.dump'), 'utf8');

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qualyx-backup-'));
  backups = path.join(tmp, 'backups');
  log = path.join(tmp, 'calls.log');
  stubBin();
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('backup.sh', () => {
  it('writes an encrypted dump that restore.sh decrypts, and says it skipped the upload without S3 settings', () => {
    const backup = run('backup.sh');
    expect(backup.status).toBe(0);
    expect(backup.out).toContain('skipping off-site upload');
    expect(calls()).toEqual([expect.stringMatching(/^pg_dump -Fc -f .+db\.dump$/)]);

    const [file] = backupFiles();
    expect(file).toMatch(/^qualyx-\d{4}-\d\d-\d\dT\d{6}Z\.dump\.enc$/);
    const encrypted = fs.readFileSync(path.join(backups, file));
    expect(encrypted.subarray(0, 8).toString()).toBe('Salted__');
    expect(encrypted.toString('latin1')).not.toContain('secret rows');
    expect(fs.readdirSync(backups)).toEqual([file]); // no plaintext or work dir left behind

    const restore = run('restore.sh', {}, [path.join(backups, file), 'qualyx_drill']);
    expect(restore.status).toBe(0);
    expect(calls()).toContainEqual(expect.stringMatching(/^pg_restore --clean --if-exists --exit-on-error -d qualyx_drill /));
    expect(restored()).toBe(DUMP);
  });

  it('uploads to the bucket with the S3 settings, and restore.sh fetches the latest from there', () => {
    expect(run('backup.sh', S3).status).toBe(0);
    const [file] = backupFiles();
    expect(calls()).toContain(`rclone copyto ${path.join(backups, file)} :s3:qualyx-backups/qualyx/${file}`);
    expect(calls()).toContain(
      'rclone env endpoint=https://account.r2.cloudflarestorage.com provider=Cloudflare key=key-id',
    );

    // An older object, to check that "latest" picks the newest.
    fs.writeFileSync(path.join(tmp, 's3/qualyx-backups/qualyx/qualyx-2020-01-01T000000Z.dump.enc'), 'old');
    fs.rmSync(backups, { recursive: true }); // the server is gone
    const restore = run('restore.sh', S3, ['latest', 'qualyx_drill']);
    expect(restore.status).toBe(0);
    expect(restore.out).toContain(`restored ${file} into qualyx_drill`);
    expect(restored()).toBe(DUMP);
  });

  it('keeps 14 days of backups here', () => {
    fs.mkdirSync(backups);
    const day = 24 * 60 * 60;
    const age = (name: string, days: number) => {
      fs.writeFileSync(path.join(backups, name), 'x');
      const t = Date.now() / 1000 - days * day;
      fs.utimesSync(path.join(backups, name), t, t);
    };
    age('qualyx-old.dump.enc', 20);
    age('qualyx-2026-01-01.dump', 20); // unencrypted ones from before
    age('qualyx-recent.dump.enc', 10);
    age('other-file', 20);

    expect(run('backup.sh').status).toBe(0);
    const left = fs.readdirSync(backups);
    expect(left).toContain('qualyx-recent.dump.enc');
    expect(left).toContain('other-file');
    expect(left).not.toContain('qualyx-old.dump.enc');
    expect(left).not.toContain('qualyx-2026-01-01.dump');
  });

  it('pings the heartbeat URL after a good backup', () => {
    expect(run('backup.sh', { BACKUP_HEARTBEAT_URL: 'https://hc-ping.com/abc' }).status).toBe(0);
    expect(calls()).toContain('wget -q -T 10 -O /dev/null https://hc-ping.com/abc');
  });

  it('fails loudly when pg_dump fails, leaving nothing behind and uploading nothing', () => {
    const result = run('backup.sh', { ...S3, STUB_FAIL: 'pg_dump', BACKUP_HEARTBEAT_URL: 'https://hc-ping.com/abc' });
    expect(result.status).not.toBe(0);
    expect(result.out).toContain('BACKUP FAILED');
    expect(fs.readdirSync(backups)).toEqual([]);
    expect(calls().some((c) => c.startsWith('rclone'))).toBe(false);
    expect(calls()).toContain('wget -q -T 10 -O /dev/null https://hc-ping.com/abc/fail');
  });

  it('fails loudly when the upload fails, keeping the local copy', () => {
    const result = run('backup.sh', { ...S3, STUB_FAIL: 'rclone' });
    expect(result.status).not.toBe(0);
    expect(result.out).toContain('BACKUP FAILED');
    expect(backupFiles()).toHaveLength(1);
  });

  it('refuses to back up without a passphrase', () => {
    const result = run('backup.sh', { BACKUP_PASSPHRASE: '' });
    expect(result.status).toBe(2);
    expect(result.out).toContain('BACKUP_PASSPHRASE is not set');
    expect(calls()).toEqual([]);
  });
});

describe('restore.sh', () => {
  it('stops on a wrong passphrase before touching the database', () => {
    expect(run('backup.sh').status).toBe(0);
    const [file] = backupFiles();
    const result = run('restore.sh', { BACKUP_PASSPHRASE: 'wrong' }, [path.join(backups, file), 'qualyx_drill']);
    expect(result.status).not.toBe(0);
    expect(result.out).toContain('decryption failed');
    expect(calls().some((c) => c.startsWith('pg_restore'))).toBe(false);
  });

  it('refuses to overwrite the live database unless asked to', () => {
    expect(run('backup.sh').status).toBe(0);
    const file = path.join(backups, backupFiles()[0]);
    const refused = run('restore.sh', {}, [file, 'qualyx']);
    expect(refused.status).toBe(2);
    expect(refused.out).toContain('refusing to overwrite the live database');
    expect(run('restore.sh', { RESTORE_INTO_LIVE: 'yes' }, [file, 'qualyx']).status).toBe(0);
    expect(restored()).toBe(DUMP);
  });

  it('needs the S3 settings to download', () => {
    const result = run('restore.sh', {}, ['latest', 'qualyx_drill']);
    expect(result.status).toBe(2);
    expect(result.out).toContain('are needed to download latest');
  });

  it('stops when listing the bucket fails', () => {
    const result = run('restore.sh', { ...S3, STUB_FAIL: 'rclone' }, ['latest', 'qualyx_drill']);
    expect(result.status).toBe(3);
    expect(result.out).not.toContain('no backups');
    expect(calls().some((c) => c.startsWith('pg_restore'))).toBe(false);
  });
});

describe('settings from the vault', () => {
  const settingsFile = () => path.join(tmp, 'settings.env');

  it('backs up and restores with the settings file only', () => {
    fs.writeFileSync(settingsFile(), "POSTGRES_PASSWORD='owner'\nBACKUP_PASSPHRASE='from the vault $x'\n");
    const env = { SETTINGS_FILE: settingsFile(), BACKUP_PASSPHRASE: '' };
    expect(run('backup.sh', env).status).toBe(0);
    const file = path.join(backups, backupFiles()[0]);
    expect(run('restore.sh', { ...env, PGDATABASE: 'qualyx' }, [file, 'scratch']).status).toBe(0);
    expect(fs.readFileSync(path.join(tmp, 'restored.dump'), 'utf8')).toBe(DUMP);
    // The passphrase really came from the file, unchanged
    expect(run('restore.sh', { BACKUP_PASSPHRASE: PASSPHRASE }, [file, 'scratch']).status).not.toBe(0);
    expect(run('restore.sh', { BACKUP_PASSPHRASE: 'from the vault $x' }, [file, 'scratch']).status).toBe(0);
  });
});

describe('split-env.mjs (self-hosting without a vault)', () => {
  const split = () => spawnSync(process.execPath, [path.join(SCRIPTS, 'split-env.mjs'), tmp], { encoding: 'utf8' });
  const settings = (name: string) => parseEnv(fs.readFileSync(path.join(tmp, 'settings', name, '.env'), 'utf8'));

  beforeEach(() => {
    const gid = process.getgid!();
    fs.writeFileSync(path.join(tmp, 'settings.json'), JSON.stringify({
      db: { gid, keys: ['POSTGRES_PASSWORD'] },
      web: { gid, keys: ['DATABASE_URL', 'AUTH_SECRET'], optional: ['FIGMA_TOKEN', 'JIRA_EMAIL'] },
    }));
  });

  it('gives each service only its own settings, unchanged and not readable by others', () => {
    fs.writeFileSync(path.join(tmp, '.env'), 'POSTGRES_PASSWORD=owner\nQUALYX_APP_DB_PASSWORD=app\nAUTH_SECRET="it\'s $1 #2"\nFIGMA_TOKEN=\nJIRA_EMAIL=a@b.test\n');
    expect(split().status).toBe(0);
    expect(settings('db')).toEqual({ POSTGRES_PASSWORD: 'owner' });
    expect(settings('web')).toEqual({
      DATABASE_URL: 'postgres://qualyx_app:app@db:5432/qualyx', AUTH_SECRET: "it's $1 #2", JIRA_EMAIL: 'a@b.test',
    });
    expect(fs.statSync(path.join(tmp, 'settings', 'web', '.env')).mode & 0o777).toBe(0o640);

    // Only a service whose settings changed gets a new file, because deploy.sh restarts on that
    const inode = (name: string) => fs.statSync(path.join(tmp, 'settings', name, '.env')).ino;
    const before = { db: inode('db'), web: inode('web') };
    fs.appendFileSync(path.join(tmp, '.env'), 'FIGMA_TOKEN=new\n');
    expect(split().status).toBe(0);
    expect(inode('db')).toBe(before.db);
    expect(inode('web')).not.toBe(before.web);
    expect(settings('web').FIGMA_TOKEN).toBe('new');
  });

  it('refuses a value that sh would run as a command, and writes nothing', () => {
    const file = path.join(tmp, 'settings.json');
    const services = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ web: services.web, db: { ...services.db, shell: true } }));
    fs.writeFileSync(path.join(tmp, '.env'), 'POSTGRES_PASSWORD="it\'s"\nQUALYX_APP_DB_PASSWORD=app\nAUTH_SECRET=x\n');
    const result = split();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('POSTGRES_PASSWORD');
    expect(result.stderr).not.toContain("it's");
    expect(fs.existsSync(path.join(tmp, 'settings'))).toBe(false);
  });

  it('names a missing setting and writes nothing', () => {
    fs.writeFileSync(path.join(tmp, '.env'), 'POSTGRES_PASSWORD=owner\nQUALYX_APP_DB_PASSWORD=app\n');
    const result = split();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('AUTH_SECRET (web)');
    expect(fs.existsSync(path.join(tmp, 'settings'))).toBe(false);
  });
});

describe('which service gets which secret (deploy/settings.json)', () => {
  const deploy = path.resolve(SCRIPTS, '..');
  const parts: Record<string, { gid: number; keys: string[]; optional?: string[] }> = JSON.parse(
    fs.readFileSync(path.join(deploy, 'settings.json'), 'utf8'),
  );
  const services = (key: string) =>
    Object.keys(parts).filter((name) => [...parts[name].keys, ...(parts[name].optional ?? [])].includes(key)).sort();

  it('keeps the database owner and the backup key away from the web app and the worker', () => {
    expect(services('POSTGRES_PASSWORD')).toEqual(['backup', 'db']);
    expect(services('BACKUP_PASSPHRASE')).toEqual(['backup']);
    expect(services('ANTHROPIC_API_KEY')).toEqual(['worker']);
    expect(services('QUALYX_API_KEY')).toEqual(['web']);
  });

  it('marks the services that read their settings with sh', () => {
    expect(Object.keys(parts).filter((name) => (parts[name] as { shell?: boolean }).shell)).toEqual(['db', 'backup']);
  });

  it('gives the web app every setting it reads', () => {
    for (const key of ['DATABASE_URL', 'AUTH_SECRET', 'QUALYX_ENCRYPTION_KEY', 'QUALYX_API_KEY', 'QUALYX_API_RATE_LIMIT_PER_MINUTE',
      'QUALYX_MONTHLY_BUDGET_USD', 'QUALYX_PASSWORD_LOGIN', 'OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_DISPLAY_NAME',
      'OIDC_ALLOWED_DOMAINS', 'OIDC_TRUST_EMAIL', 'OIDC_DEFAULT_WORKSPACE', 'OIDC_DEFAULT_ROLE', 'OIDC_SESSION_HOURS', 'JIRA_BASE_URL',
      'JIRA_EMAIL', 'JIRA_API_TOKEN', 'FIGMA_TOKEN', 'MAILOSAUR_API_KEY', 'MAILOSAUR_SERVER_ID']) expect(services(key), key).toContain('web');
  });

  it('mounts one folder per service and passes no secret through the environment', () => {
    const compose = fs.readFileSync(path.join(deploy, 'docker-compose.yml'), 'utf8');
    for (const name of Object.keys(parts)) expect(compose).toContain(`source: "\${SETTINGS_DIR:-/run/qualyx}/${name}", target: /run/settings, read_only: true`);
    const secrets = Object.values(parts).flatMap((part) => [...part.keys, ...(part.optional ?? [])]);
    for (const key of new Set(secrets)) expect(compose).not.toMatch(new RegExp(`\\b${key}:|\\$\\{${key}\\b`));
    expect(compose).not.toMatch(/^\s*env_file:/m);
  });
});

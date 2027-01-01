// Without a vault: splits deploy/.env into deploy/settings/<service>/.env, so each service gets only what settings.json
// gives it. deploy.sh runs this as root in a container, because the files must belong to the services' group.
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

const dir = process.argv[2];
const env = parseEnv(readFileSync(join(dir, '.env'), 'utf8'));
if (env.QUALYX_APP_DB_PASSWORD) env.DATABASE_URL = `postgres://qualyx_app:${encodeURIComponent(env.QUALYX_APP_DB_PASSWORD)}@db:5432/qualyx`;
const services = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'));

// "shell" services read the file with sh, where backticks would run the value as a command.
const quote = (key, shell) => {
  const q = (shell ? ["'"] : ["'", '`']).find((c) => !env[key].includes(c));
  if (!q) {
    console.error(`${key} has a quote that cannot be passed on: choose another value`);
    process.exit(1);
  }
  return `${key}=${q}${env[key]}${q}\n`;
};
const missing = Object.entries(services).flatMap(([name, s]) => s.keys.filter((k) => !env[k]).map((k) => `${k} (${name})`));
if (missing.length) {
  console.error(`deploy/.env has no value for: ${missing.join(', ')}`);
  process.exit(1);
}
const texts = Object.entries(services).map(([name, { gid, shell, keys, optional = [] }]) =>
  [name, gid, [...keys, ...optional.filter((k) => env[k])].map((k) => quote(k, shell)).join('')]);
for (const [name, gid, text] of texts) {
  const folder = join(dir, 'settings', name);
  const file = join(folder, '.env');
  if (existsSync(file) && statSync(file).gid === gid && readFileSync(file, 'utf8') === text) continue; // deploy.sh restarts services whose file is new
  mkdirSync(folder, { recursive: true });
  writeFileSync(`${file}.new`, text, { mode: 0o600 });
  for (const [path, mode] of [[folder, 0o750], [`${file}.new`, 0o640]]) {
    chownSync(path, process.getuid(), gid);
    chmodSync(path, mode);
  }
  renameSync(`${file}.new`, file);
}

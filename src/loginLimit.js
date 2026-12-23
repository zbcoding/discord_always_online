import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Hard cap on full logins per account. Kept on disk so a crash/restart loop cannot get around it:
// container restarts keep the file, while a new deployment starts with an empty one.
export const MAX_LOGINS = 10;
const WINDOW_MS = 24 * 60 * 60000;
const FILE = join(process.env.STATE_DIR || tmpdir(), 'discord-always-online-logins.json');

function readRecent() {
  let history;
  try {
    history = JSON.parse(readFileSync(FILE, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
  const cutoff = Date.now() - WINDOW_MS;
  return Object.fromEntries(
    Object.entries(history)
      .map(([key, times]) => [key, times.filter((time) => time > cutoff)])
      .filter(([, times]) => times.length > 0),
  );
}

// Identifies the account's token without storing it. A new token gets a fresh allowance.
function keyFor(token) {
  return createHash('sha256').update(token).digest('hex').slice(0, 16);
}

export function canLogIn(token) {
  return (readRecent()[keyFor(token)]?.length ?? 0) < MAX_LOGINS;
}

// Must be called before the login is sent, so a crash right after it still counts.
export function recordLogin(token) {
  const history = readRecent();
  (history[keyFor(token)] ??= []).push(Date.now());
  writeFileSync(`${FILE}.tmp`, JSON.stringify(history));
  renameSync(`${FILE}.tmp`, FILE);
}

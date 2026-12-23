import { getAccounts } from './accounts.js';
import { openGateway } from './gateway.js';
import { sendError, sendInfo } from './error.js';
import { MAX_LOGINS, canLogIn, recordLogin } from './loginLimit.js';

// Discord rejected the token, or this app sent something invalid. Repeating the login cannot help
// and repeated logins with a rejected token put the account at risk, so these are never retried.
const TOKEN_REJECTED_CODES = [4003, 4004];
const FATAL_CODES = [...TOKEN_REJECTED_CODES, 4001, 4002, 4010, 4011, 4012, 4013, 4014];

// Retry delays: 5s, 10s, 20s, ... capped at 30 min. The count only resets after a connection has
// lasted STABLE_MS, so an account that is dropped right after every login still backs off.
const BASE_BACKOFF_MS = 5000;
const MAX_BACKOFF_MS = 30 * 60000;
const STABLE_MS = 10 * 60000;
const ALERT_AFTER_FAILURES = 3;

const botInstances = [];

export function initializeBots() {
  for (const [id, account] of getAccounts().entries()) {
    botInstances.push({
      id,
      token: account.token,
      properties: account.properties,
      name: account.name ?? `Bot #${id}`,
      username: null,
      status: 'disconnected', // 'connecting' | 'connected' | 'error' (stopped) | 'disconnected'
      gateway: null,
      session: null, // Resumable gateway session
      failures: 0,
      totalErrorCount: 0,
      lastError: null,
      lastErrorTime: null,
      lastReconnect: null,
      announced: false,
      retryTimer: null,
      stableTimer: null,
      refreshTimer: null,
    });
  }
  console.log(`Initialized ${botInstances.length} account(s) with independent connections`);
}

function log(bot, message) {
  console.log(`[${new Date().toISOString()}] [Bot #${bot.id}] ${message}`);
}

function describe(bot) {
  return `Account ${bot.username ?? bot.name}`;
}

function clearTimers(bot) {
  clearTimeout(bot.retryTimer);
  clearTimeout(bot.stableTimer);
  clearTimeout(bot.refreshTimer);
}

function recordError(bot, message) {
  bot.failures++;
  bot.totalErrorCount++;
  bot.lastError = message;
  bot.lastErrorTime = new Date();
}

// Take an account offline until the app is restarted.
function stop(bot, message) {
  recordError(bot, message);
  bot.status = 'error';
  log(bot, `${message} - stopped, will not log in again`);
  sendError(`${describe(bot)}: ${message}. Stopped, will not log in again until restarted.`);
}

function start(bot) {
  if (!bot.properties) {
    stop(bot, 'CLIENT_PROPERTIES is missing or invalid');
    return;
  }
  if (!bot.session && !canLogIn(bot.token)) {
    stop(bot, `Login limit reached (${MAX_LOGINS} in 24 hours)`);
    return;
  }
  bot.status = 'connecting';
  bot.lastReconnect = new Date();
  log(bot, bot.session ? 'Resuming session...' : 'Logging in...');
  bot.gateway = openGateway({
    token: bot.token,
    properties: bot.properties,
    session: bot.session,
    onLogin: () => recordLogin(bot.token),
    onUp: (user) => handleUp(bot, user),
    onClose: (result) => handleClose(bot, result),
  });
}

function handleUp(bot, user) {
  if (user) bot.username = user.username;
  bot.status = 'connected';
  bot.lastError = null;
  bot.lastErrorTime = null;
  log(bot, user ? `Connected as ${bot.username}` : 'Session resumed');

  bot.stableTimer = setTimeout(() => { bot.failures = 0; }, STABLE_MS);
  scheduleRefresh(bot);

  if (!bot.announced) {
    bot.announced = true;
    sendInfo(`Bot #${bot.id} connected successfully as ${bot.username}`);
  }
}

// Re-send the online status every 3-7 minutes
function scheduleRefresh(bot) {
  bot.refreshTimer = setTimeout(() => {
    bot.gateway.setOnline();
    scheduleRefresh(bot);
  }, (3 + Math.random() * 4) * 60000);
}

function handleClose(bot, { code, reason, session }) {
  clearTimers(bot);
  bot.session = session;
  const message = code ? `${reason} (code ${code})` : reason;

  if (FATAL_CODES.includes(code)) {
    stop(bot, TOKEN_REJECTED_CODES.includes(code) ? `Token rejected by Discord: ${message}` : message);
    return;
  }

  recordError(bot, message);
  bot.status = 'connecting';
  const delay = Math.min(BASE_BACKOFF_MS * 2 ** (bot.failures - 1), MAX_BACKOFF_MS);
  log(bot, `${message} - reconnecting in ${delay / 1000}s`);
  if (bot.failures === ALERT_AFTER_FAILURES) {
    sendError(`${describe(bot)}: ${bot.failures} connection failures in a row, still retrying. Last: ${message}`);
  }
  bot.retryTimer = setTimeout(() => start(bot), delay);
}

// Start every account, 5-15s apart
export function connectAllBots() {
  let delay = 0;
  for (const bot of botInstances) {
    if (delay > 0) log(bot, `Connecting in ${(delay / 1000).toFixed(1)}s`);
    bot.retryTimer = setTimeout(() => start(bot), delay);
    delay += 5000 + Math.random() * 10000;
  }
}

// Close every connection and cancel all pending logins
export function shutdownAllBots() {
  for (const bot of botInstances) {
    clearTimers(bot);
    bot.gateway?.close();
    if (bot.status !== 'error') bot.status = 'disconnected';
  }
  console.log(`[${new Date().toISOString()}] Closed ${botInstances.length} account(s)`);
}

export function getBotInstances() {
  return botInstances;
}

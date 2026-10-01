import dotenv from 'dotenv';
import { Client, Options } from 'discord.js-selfbot-v13';
import { sendError, sendLowError, sendInfo } from './error.js';
dotenv.config();

// Parse tokens from environment variables
function _getTokensRaw() {
  // Check for TOKENS format
  if (process.env.TOKENS) {
    let tokensStr = process.env.TOKENS.trim();

    // Handle Coolify/Docker escaped quotes: [\"token1\",\"token2\"] -> ["token1","token2"]
    if (tokensStr.includes('\\"')) {
      tokensStr = tokensStr.replace(/\\"/g, '"');
      console.log('Detected escaped quotes in TOKENS, unescaping...');
    }

    // Handle unquoted array format: [token1,token2] -> ["token1","token2"]
    // Match pattern: starts with [, contains unquoted values separated by commas, ends with ]
    if (tokensStr.startsWith('[') && tokensStr.endsWith(']') && !tokensStr.includes('"')) {
      // Extract content between brackets and split by comma
      const innerContent = tokensStr.slice(1, -1);
      const tokens = innerContent.split(',').map(t => t.trim()).filter(t => t.length > 0);
      if (tokens.length > 0) {
        console.log(`Parsed ${tokens.length} token(s) from TOKENS (unquoted array format)`);
        return tokens;
      }
    }

    // Try parsing as JSON array
    try {
      const tokens = JSON.parse(tokensStr);
      if (Array.isArray(tokens) && tokens.length > 0) {
        console.log(`Parsed ${tokens.length} token(s) from TOKENS (JSON format)`);
        return tokens;
      }
      console.warn('TOKENS is not a valid JSON array or is empty');
    } catch (err) {
      console.error('Failed to parse TOKENS as JSON:', err.message);

      // Fallback: try comma-separated format (without brackets/quotes)
      // e.g., TOKENS=token1,token2,token3
      if (!tokensStr.startsWith('[')) {
        const tokens = tokensStr.split(',').map(t => t.trim()).filter(t => t.length > 0);
        if (tokens.length > 0) {
          console.log(`Parsed ${tokens.length} token(s) from TOKENS (comma-separated format)`);
          return tokens;
        }
      }
    }
  }

  // Fall back to legacy TOKEN format
  if (process.env.TOKEN) {
    // Also try parsing TOKEN as JSON array (in case user used TOKEN instead of TOKENS)
    let tokenStr = process.env.TOKEN.trim();
    if (tokenStr.includes('\\"')) {
      tokenStr = tokenStr.replace(/\\"/g, '"');
    }

    // Handle unquoted array format for TOKEN too
    if (tokenStr.startsWith('[') && tokenStr.endsWith(']') && !tokenStr.includes('"')) {
      const innerContent = tokenStr.slice(1, -1);
      const tokens = innerContent.split(',').map(t => t.trim()).filter(t => t.length > 0);
      if (tokens.length > 0) {
        console.log(`Parsed ${tokens.length} token(s) from TOKEN (unquoted array format)`);
        return tokens;
      }
    }

    if (tokenStr.startsWith('[')) {
      try {
        const tokens = JSON.parse(tokenStr);
        if (Array.isArray(tokens) && tokens.length > 0) {
          console.log(`Parsed ${tokens.length} token(s) from TOKEN (JSON format)`);
          return tokens;
        }
      } catch (err) {
        // Not JSON, treat as single token
      }
    }
    console.log('Using single token from TOKEN');
    return [process.env.TOKEN];
  }

  throw new Error('No tokens found. Please set either TOKENS (JSON array) or TOKEN (single value) in .env');
}

function getTokens() {
  const rawTokens = _getTokensRaw();
  return rawTokens.map(t => {
    if (typeof t === 'object' && t !== null) {
      return { name: t.name || null, token: t.token || t.value || null };
    }
    if (typeof t === 'string') {
      const colonIndex = t.indexOf(':');
      if (colonIndex > 0) {
        return { name: t.substring(0, colonIndex).trim(), token: t.substring(colonIndex + 1).trim() };
      }
      return { name: null, token: t.trim() };
    }
    return { name: null, token: String(t).trim() };
  }).filter(t => t.token && t.token.length > 0);
}

// Store all bot instances
const botInstances = [];

// Exponential backoff after failures: 30s, 60s, 120s, ... capped at 5 min
const BASE_BACKOFF_MS = 30000;
const MAX_BACKOFF_MS = 300000;

// Set once on shutdown so failures from destroyed clients do not schedule new logins
let shuttingDown = false;

// Clients whose failure was already recorded or that were destroyed on purpose. A fatal close also
// rejects login(), and destroy() emits a close event; neither may count as a (second) failure.
const failedClients = new WeakSet();

function destroyClient(bot) {
  if (!bot.client) return;
  failedClients.add(bot.client);
  bot.client.destroy();
}

// Only the account's own user/member objects are needed to keep presence online.
// Unbounded defaults cache every message (200 per channel across every guild), user,
// member and presence the gateway delivers, which grows the heap by gigabytes over weeks.
function makeBoundedCache(getSelfId) {
  const isSelf = (entity) => entity.id === getSelfId();
  return Options.cacheWithLimits({
    ...Options.defaultMakeCacheSettings,
    MessageManager: 0,
    PresenceManager: 0,
    // maxSize 0 would also drop the client's own entry; 1 + keepOverLimit retains it
    UserManager: { maxSize: 1, keepOverLimit: isSelf },
    GuildMemberManager: { maxSize: 1, keepOverLimit: isSelf },
  });
}

// Create bot instances for all tokens. Clients are created per login attempt in startBot().
export function initializeBots() {
  for (const [id, { token, name }] of getTokens().entries()) {
    botInstances.push({
      id,
      client: null,
      token,
      providedName: name,
      username: null,
      lastReconnect: null,
      status: 'disconnected', // 'connecting' | 'connected' | 'error' | 'disconnected'
      errorCount: 0,
      totalErrorCount: 0,
      lastError: null,
      lastErrorTime: null,
      consecutiveErrors: 0, // Track consecutive failures for backoff
      startTimeout: null, // Pending (staggered or backoff) login
      connectionTimeout: null,
      statusTimeout: null,
      firstConnect: true,
    });
  }

  console.log(`Initialized ${botInstances.length} bot instance(s) with independent connections`);
  return botInstances;
}

function displayName(bot) {
  return bot.client?.user?.username ?? bot.username ?? bot.providedName ?? `Bot #${bot.id}`;
}

// Get username for a specific bot instance
export function getUsername(botId = 0) {
  const bot = botInstances[botId];
  return bot ? displayName(bot) : 'Unknown';
}

// Get all usernames
export function getAllUsernames() {
  return botInstances.map(displayName);
}

// Mask token for safe logging
function maskToken(token) {
  if (!token) return '***MASKED***';
  return token.length > 8
    ? `${token.substring(0, 4)}...${token.substring(token.length - 4)}`
    : '***MASKED***';
}

// Mask token occurrences in a string
function maskTokenInString(str, token) {
  if (!str || !token || !str.includes(token)) return str;
  return str.replace(new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), maskToken(token));
}

function log(bot, message) {
  console.log(`[${new Date().toISOString()}] [Bot #${bot.id}] ${message}`);
}

// Attach event handlers to a freshly created client. Events from a client that has
// since been replaced by a newer login attempt are ignored.
function attachHandlers(botInstance, client) {
  const { id } = botInstance;
  const on = (event, handler) => client.on(event, (...args) => {
    if (botInstance.client === client) handler(...args);
  });

  on("error", async (err) => {
    const username = getUsername(id);
    let errorMessage = `Account: ${username} (Bot #${id}, Token: ${maskToken(botInstance.token)}) `;
    const errStr = err.toString();

    // Track error in bot instance. Client errors are not connection loss; status is driven by
    // gateway events and markFailed(), so a working connection is not reported (or replaced) as failed.
    botInstance.errorCount++;
    botInstance.totalErrorCount++;
    botInstance.lastError = maskTokenInString(errStr, botInstance.token);
    botInstance.lastErrorTime = new Date();

    // Log full error details for debugging
    console.log(`[${new Date().toISOString()}] [Bot #${id}] ERROR DETAILS:`);
    console.log(`  Error type: ${err.name || 'Unknown'}`);

    // Mask token in error message if present
    const safeMessage = maskTokenInString(err.message || errStr, botInstance.token);

    console.log(`  Error message: ${safeMessage}`);
    console.log(`  Error count: ${botInstance.errorCount}, total: ${botInstance.totalErrorCount}`);

    if (err.code) {
      console.log(`  Error code: ${err.code}`);
    }

    // Show stack trace for debugging (first 3 lines, with tokens masked)
    if (err.stack) {
      const stackLines = maskTokenInString(
        err.stack.split('\n').slice(0, 3).join('\n'),
        botInstance.token
      );
      console.log(`  Stack trace:\n${stackLines}`);
    }

    // Handle specific error codes and types
    if (errStr.includes("TOKEN_INVALID") || errStr.includes("Incorrect token") || errStr.includes("401") || errStr.includes("Unauthorized")) {
      console.log(`  AUTHENTICATION ERROR - Invalid Discord token`);
      console.log(`     Possible causes:`);
      console.log(`       - Token has been revoked/reset`);
      console.log(`       - Token format is incorrect`);
      console.log(`       - Account may be locked or disabled`);
      errorMessage += `Authentication failed - Invalid token.\n`;
      sendError(errorMessage);
    } else if (errStr.includes("ECONNREFUSED") || errStr.includes("ENOTFOUND")) {
      console.log(`  Network connection error - check internet connectivity`);
      errorMessage += `Network connection error. ${safeMessage}\n`;
      sendLowError(errorMessage);
    } else if (errStr.includes("429") || errStr.includes("rate limit")) {
      console.log(`  RATE LIMITED by Discord - backing off`);
      errorMessage += `Rate limited by Discord. ${safeMessage}\n`;
      sendLowError(errorMessage);
    } else {
      // Unknown error - send to webhook (details logged above with the token masked)
      errorMessage += `An error occurred. ${safeMessage}\n`;
      sendLowError(errorMessage);
    }

    console.log(''); // Blank line for readability
  });

  // The library resumes or re-identifies on its own after recoverable closes.
  on('shardReconnecting', () => {
    botInstance.status = 'connecting';
    log(botInstance, 'Gateway connection lost, reconnecting...');
  });

  on('shardResume', (_shardId, replayedEvents) => {
    botInstance.status = 'connected';
    log(botInstance, `Gateway session resumed (${replayedEvents} events replayed)`);
  });

  // After a re-identify the client is already ready, so only shardReady fires (not ready).
  on('shardReady', () => {
    if (!client.readyAt) return;
    botInstance.status = 'connected';
    log(botInstance, 'Gateway session re-identified');
  });

  // Fatal close: the library will not reconnect this client.
  on('shardDisconnect', (event) => {
    const reason = event.reason ? `: ${event.reason}` : '';
    markFailed(botInstance, client, `Gateway closed permanently (code ${event.code}${reason})`, {
      retry: event.code !== 4004, // 4004 = authentication failed
    });
  });

  // Emitted (instead of a silent destroy) when Discord rejects the token during a reconnect.
  on('invalidated', () => {
    markFailed(botInstance, client, 'Session invalidated - token rejected by Discord', { retry: false });
  });

  // Monitor presence changes to detect if status goes idle
  on('presenceUpdate', (oldPresence, newPresence) => {
    if (!client.user || newPresence.userId !== client.user.id) return;
    const newStatus = newPresence.status;

    if (newStatus === 'idle' || newStatus === 'dnd') {
      console.log(`[${new Date().toISOString()}] [Bot #${id}] Status changed to ${newStatus.toUpperCase()}, will return to online`);

      const randomDelay = (Math.random() * 5 + 5) * 1000;
      setTimeout(() => {
        if (client.user) {
          try {
            client.user.setStatus('online');
            console.log(`[${new Date().toISOString()}] [Bot #${id}] Returned status to ONLINE after ${(randomDelay/1000).toFixed(1)}s`);
          } catch (err) {
            console.log(`[${new Date().toISOString()}] [Bot #${id}] Failed to return to online:`, err.message);
          }
        }
      }, randomDelay);
    }
  });

  on("ready", () => {
    botInstance.username = client.user.username;
    botInstance.status = 'connected';
    botInstance.errorCount = 0;
    botInstance.consecutiveErrors = 0;
    botInstance.lastError = null;
    botInstance.lastErrorTime = null;

    // Clear connection timeout if it exists
    if (botInstance.connectionTimeout) {
      clearTimeout(botInstance.connectionTimeout);
      botInstance.connectionTimeout = null;
    }

    console.log(`[${new Date().toISOString()}] [Bot #${id}] Successfully connected as ${client.user.username}`);
    console.log(`  User ID: ${client.user.id}`);
    console.log(`  Tag: ${client.user.tag}`);

    // Send startup notification on first successful connect
    if (botInstance.firstConnect) {
      botInstance.firstConnect = false;
      sendInfo(`Bot #${id} connected successfully as ${client.user.username}`);
    }

    // Set status to online
    try {
      client.user.setStatus('online');
      console.log(`[${new Date().toISOString()}] [Bot #${id}] Status set to ONLINE`);
    } catch (err) {
      console.log(`[${new Date().toISOString()}] [Bot #${id}] Failed to set status:`, err.message);
    }

    // Schedule status refreshes with randomized timing (3-7 minutes)
    function scheduleStatusRefresh() {
      if (botInstance.statusTimeout) {
        clearTimeout(botInstance.statusTimeout);
      }

      const minMinutes = 3;
      const maxMinutes = 7;
      const randomMs = (Math.random() * (maxMinutes - minMinutes) + minMinutes) * 60 * 1000;

      botInstance.statusTimeout = setTimeout(() => {
        if (client.user) {
          try {
            client.user.setStatus('online');
            console.log(`[${new Date().toISOString()}] [Bot #${id}] Status refreshed`);
            scheduleStatusRefresh();
          } catch (err) {
            console.log(`[${new Date().toISOString()}] [Bot #${id}] Status refresh failed:`, err.message);
            scheduleStatusRefresh();
          }
        }
      }, randomMs);
    }

    scheduleStatusRefresh();
  });
}

// Record a failed connection and, if retryable, schedule a fresh login with exponential backoff.
// Only the first failure of the bot's current client counts.
function markFailed(bot, client, message, { retry }) {
  if (bot.client !== client || failedClients.has(client)) return;
  failedClients.add(client);
  clearTimeout(bot.connectionTimeout);
  bot.connectionTimeout = null;
  bot.status = 'error';
  bot.lastError = message;
  bot.lastErrorTime = new Date();
  bot.errorCount++;
  bot.totalErrorCount++;
  bot.consecutiveErrors++;

  const summary = `Account ${displayName(bot)} (Token: ${maskToken(bot.token)}): ${message}`;
  if (!retry) {
    log(bot, `${message} - not retrying`);
    sendError(`${summary}. Not retrying automatically.`);
    return;
  }

  const backoffMs = Math.min(BASE_BACKOFF_MS * 2 ** (bot.consecutiveErrors - 1), MAX_BACKOFF_MS);
  log(bot, `${message} - retrying in ${backoffMs / 1000}s`);
  // Alert loudly on the first failure of a streak only; retries go to the low-priority webhook
  const notify = bot.consecutiveErrors === 1 ? sendError : sendLowError;
  notify(`${summary}. Retrying in ${backoffMs / 1000}s.`);
  scheduleStart(bot, backoffMs);
}

function scheduleStart(bot, delayMs) {
  if (shuttingDown) return;
  clearTimeout(bot.startTimeout);
  bot.startTimeout = setTimeout(() => {
    bot.startTimeout = null;
    startBot(bot);
  }, delayMs);
}

// Replace the bot's client with a new one and log in. A destroyed client cannot be reused.
function startBot(bot) {
  if (shuttingDown) return;
  destroyClient(bot);
  clearTimeout(bot.statusTimeout);
  bot.statusTimeout = null;

  const client = new Client({
    checkUpdate: false,
    makeCache: makeBoundedCache(() => client.user?.id),
  });
  attachHandlers(bot, client);
  bot.client = client;
  bot.status = 'connecting';
  bot.lastReconnect = new Date();
  log(bot, 'Logging in...');

  client.login(bot.token).catch(err => {
    markFailed(bot, client, `Login failed: ${maskTokenInString(err.message, bot.token)}`, {
      retry: err.code !== 'TOKEN_INVALID',
    });
  });

  // Detect hanging connections
  clearTimeout(bot.connectionTimeout);
  bot.connectionTimeout = setTimeout(() => {
    bot.connectionTimeout = null;
    if (bot.status === 'connecting') {
      markFailed(bot, client, 'Connection timeout - no ready event from Discord after 60s', { retry: true });
    }
  }, 60000);
}

// Connect all bots that are neither connected, connecting, nor already scheduled to start
export function connectAllBots(stagger = true, silentSkip = false) {
  if (botInstances.length === 0) {
    throw new Error('No bot instances initialized. Call initializeBots() first.');
  }

  if (!silentSkip) {
    console.log(`Connecting ${botInstances.length} bot(s)${stagger ? ' with staggered timing' : ''}...`);
  }

  botInstances.forEach((bot, index) => {
    if (bot.status === 'connected' || bot.status === 'connecting' || bot.startTimeout) {
      if (!silentSkip) log(bot, `Already ${bot.startTimeout ? 'scheduled' : bot.status}, skipping`);
      return;
    }

    const delay = stagger ? index * getRandomDelay(5000, 15000) : 0;
    if (delay > 0) log(bot, `Connecting in ${(delay / 1000).toFixed(1)}s`);
    scheduleStart(bot, delay);
  });
}

// Helper to get random delay
function getRandomDelay(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

// Graceful shutdown - destroy all clients and clear timers
export function shutdownAllBots() {
  shuttingDown = true;
  console.log(`[${new Date().toISOString()}] Shutting down ${botInstances.length} bot(s)...`);
  for (const bot of botInstances) {
    clearTimeout(bot.startTimeout);
    clearTimeout(bot.connectionTimeout);
    clearTimeout(bot.statusTimeout);
    bot.startTimeout = bot.connectionTimeout = bot.statusTimeout = null;
    try {
      destroyClient(bot);
      bot.status = 'disconnected';
      log(bot, 'Destroyed');
    } catch (err) {
      log(bot, `Error during shutdown: ${err.message}`);
    }
  }
}

// Get bot instances (for external use if needed)
export function getBotInstances() {
  return botInstances;
}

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

  throw new Error('No tokens found. Set TOKEN0, TOKEN1, ... (or TOKENS or TOKEN)');
}

// Decode the browser's client properties: the base64 x-super-properties header value, or JSON.
// Returns null if missing or unusable. There is no default on purpose: Discord revokes tokens used
// by a client that does not match the browser they were issued to.
function parseClientProperties(raw) {
  if (!raw) return null;
  let properties = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    try {
      properties = JSON.parse(text.startsWith('{') ? text : Buffer.from(text, 'base64').toString('utf8'));
    } catch {
      return null;
    }
  }
  const required = [properties?.os, properties?.browser, properties?.browser_user_agent];
  return required.every(value => typeof value === 'string' && value) ? properties : null;
}

function accountFromObject(t) {
  return { name: t.name || null, token: t.token || t.value || null, properties: t.client_properties || t.properties };
}

// One numbered variable: {"name": "...", "token": "...", "client_properties": "..."} or just the token.
// Errors must not include the value, as they are logged and sent to the webhook.
function parseNumberedAccount(key) {
  const text = process.env[key].trim();
  if (!/^[{["']/.test(text)) return { name: key, token: text };
  let account;
  try {
    // Coolify/Docker may escape the quotes
    account = accountFromObject(JSON.parse(text.replace(/\\"/g, '"')));
  } catch {
    throw new Error(`${key} is not valid JSON`);
  }
  if (typeof account.token !== 'string' || !account.token.trim()) throw new Error(`${key} has no "token"`);
  return { ...account, name: account.name ?? key, token: account.token.trim() };
}

// Accounts from TOKEN0, TOKEN1, ... Gaps are allowed.
function getNumberedAccounts() {
  return Object.keys(process.env)
    .map(key => /^TOKEN(\d+)$/.exec(key)?.[1])
    .filter(n => n !== undefined && process.env[`TOKEN${n}`].trim())
    .sort((a, b) => a - b)
    .map(n => parseNumberedAccount(`TOKEN${n}`));
}

function getListedAccounts() {
  return _getTokensRaw().map(t => {
    if (typeof t === 'object' && t !== null) {
      return accountFromObject(t);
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

// Accounts to keep online. Numbered variables replace TOKENS and TOKEN, so no account is loaded twice.
// properties is null when no valid client properties are configured.
export function getAccounts() {
  const numbered = getNumberedAccounts();
  const accounts = numbered.length > 0 ? numbered : getListedAccounts();
  return accounts.map(account => ({
    ...account,
    properties: parseClientProperties(account.properties || process.env.CLIENT_PROPERTIES),
  }));
}

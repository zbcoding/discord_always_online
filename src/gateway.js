import WebSocket from 'ws';

const GATEWAY_URL = 'wss://gateway.discord.gg';
const SETUP_TIMEOUT_MS = 60000;

const Op = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  PRESENCE_UPDATE: 3,
  RESUME: 6,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
};

// The web client's capabilities without AUTH_TOKEN_REFRESH (1 << 8): this app cannot store a
// replacement token, so it must not ask for one.
const CAPABILITIES = 1767421 & ~(1 << 8);

const ONLINE = { status: 'online', since: 0, activities: [], afk: false };

/**
 * Open one gateway connection. Never reconnects by itself: the caller decides what to do in onClose.
 * @param {object} options
 * @param {string} options.token - Discord user token
 * @param {object} options.properties - Client properties of the browser the token was issued to
 * @param {{id: string, url: string, seq: number}|null} options.session - Session to resume, or null to log in
 * @param {() => void} options.onLogin - Called right before a full login (not a resume) is sent
 * @param {(user: object|null) => void} options.onUp - Connected; user is null when a session was resumed
 * @param {(result: {code: number|null, reason: string, session: object|null}) => void} options.onClose -
 *   Called once if the connection ends for any reason other than close(). session is null if not resumable.
 * @returns {{setOnline: () => void, close: () => void}}
 */
export function openGateway({ token, properties, session, onLogin, onUp, onClose }) {
  let ended = false;
  let acked = true;
  let heartbeatTimer = null;

  const ws = new WebSocket(new URL('/?encoding=json&v=9', session?.url ?? GATEWAY_URL), {
    handshakeTimeout: 30000,
    headers: { 'User-Agent': properties.browser_user_agent, Origin: 'https://discord.com' },
  });

  const setupTimer = setTimeout(() => drop('No ready event from Discord after 60s'), SETUP_TIMEOUT_MS);

  function send(op, d) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ op, d }));
  }

  // Closing with 1000 ends the Discord session; any other code keeps it resumable.
  function end(closeCode) {
    ended = true;
    clearTimeout(setupTimer);
    clearTimeout(heartbeatTimer);
    ws.close(closeCode);
  }

  function finish(code, reason) {
    if (ended) return;
    end(4000);
    onClose({ code, reason, session });
  }

  function drop(reason) {
    finish(null, reason);
  }

  function beat() {
    send(Op.HEARTBEAT, session?.seq ?? null);
  }

  function scheduleBeat(delay, interval) {
    heartbeatTimer = setTimeout(() => {
      if (!acked) return drop('Heartbeat not acknowledged');
      acked = false;
      beat();
      scheduleBeat(interval, interval);
    }, delay);
  }

  function authenticate() {
    if (session) {
      send(Op.RESUME, { token, session_id: session.id, seq: session.seq });
    } else {
      onLogin();
      send(Op.IDENTIFY, {
        token,
        capabilities: CAPABILITIES,
        properties,
        presence: ONLINE,
        compress: false,
        client_state: { guild_versions: {} },
      });
    }
  }

  function onDispatch({ t, s, d }) {
    if (t === 'READY') {
      session = { id: d.session_id, url: d.resume_gateway_url, seq: s };
      clearTimeout(setupTimer);
      onUp(d.user);
      return;
    }
    if (session) session.seq = s;
    if (t === 'RESUMED') {
      clearTimeout(setupTimer);
      onUp(null);
    }
  }

  ws.on('message', (data) => {
    if (ended) return;
    const packet = JSON.parse(data);
    switch (packet.op) {
      case Op.DISPATCH:
        onDispatch(packet);
        break;
      case Op.HELLO: {
        const interval = packet.d.heartbeat_interval;
        scheduleBeat(interval * Math.random(), interval);
        authenticate();
        break;
      }
      case Op.HEARTBEAT:
        beat();
        break;
      case Op.HEARTBEAT_ACK:
        acked = true;
        break;
      case Op.RECONNECT:
        drop('Discord requested a reconnect');
        break;
      case Op.INVALID_SESSION:
        if (!packet.d) session = null;
        drop('Session no longer valid');
        break;
    }
  });
  ws.on('close', (code, reason) => finish(code, reason.toString() || 'Connection closed'));
  ws.on('error', (err) => drop(err.message));

  return {
    setOnline: () => send(Op.PRESENCE_UPDATE, ONLINE),
    close: () => end(1000),
  };
}

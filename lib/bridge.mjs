// The only file that talks to a bridge. Everything stays on the local network.
import https from 'node:https';
import tls from 'node:tls';

export class BridgeError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const DEADLINE = 12000;
const WRITE_GAP = 120; // The bridge asks for at most about ten commands a second.

export function isHomeAddress(ip) {
  if (typeof ip !== 'string' || !/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) return false;
  const [a, b, c, d] = ip.split('.').map(Number);
  return (
    [a, b, c, d].every((n) => n <= 255) &&
    (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))
  );
}

// The bridge uses its own certificate, so it is recognised by fingerprint. The
// check happens before anything is sent, so the key never reaches another device.
function secureSocket({ ip, port = 443, pin }) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: ip, port, rejectUnauthorized: false });
    const timer = setTimeout(
      () => socket.destroy(new BridgeError('TIMEOUT', 'The bridge does not answer.')),
      8000,
    );
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.once('secureConnect', () => {
      clearTimeout(timer);
      const cert = socket.getPeerCertificate();
      if (!cert?.fingerprint256 || (pin && cert.fingerprint256 !== pin)) {
        socket.destroy();
        return reject(
          new BridgeError(
            'CERTIFICATE',
            'The bridge shows a different certificate than last time. This can happen after a bridge update. Run "connect" again, and only press the button on your own bridge.',
          ),
        );
      }
      resolve({ socket, pin: cert.fingerprint256, name: cert.subject?.CN });
    });
  });
}

function send(agent, { ip, port = 443, key }, path, method, body) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => req.destroy(new BridgeError('TIMEOUT', 'The bridge did not answer in time.')),
      DEADLINE,
    );
    const done = (fn, value) => {
      clearTimeout(timer);
      fn(value);
    };
    const req = https.request(
      {
        host: ip,
        port,
        path,
        method,
        agent,
        headers: {
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(key ? { 'hue-application-key': key } : {}),
        },
      },
      (res) => {
        res.setEncoding('utf8');
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('error', (error) => done(reject, error));
        res.on('end', () => done(resolve, { status: res.statusCode, text }));
      },
    );
    req.on('error', (error) => done(reject, error));
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

function readAnswer({ status, text }) {
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* handled below */
  }
  const errors = Array.isArray(json)
    ? json.filter((x) => x?.error).map((x) => x.error)
    : (json?.errors ?? []);
  if (errors.length)
    throw new BridgeError(
      'REJECTED',
      errors.map((e) => e.description || `error ${e.type}`).join('; '),
      { status, type: errors[0].type },
    );
  if (status === 401 || status === 403)
    throw new BridgeError('ACCESS', 'The bridge no longer accepts the key. Run "connect" again.');
  if (status < 200 || status >= 300)
    throw new BridgeError('HTTP', `The bridge answered with error ${status}.`, { status });
  if (json === null) throw new BridgeError('ANSWER', 'The bridge sent an unreadable answer.');
  return json;
}

export function openBridge(access) {
  const agent = new https.Agent({ keepAlive: true, maxSockets: 1 });
  agent.createConnection = (_options, callback) => {
    secureSocket(access).then(({ socket }) => callback(null, socket), callback);
  };
  let nextWrite = 0;
  const request = async (path, method = 'GET', body) => {
    const reading = method === 'GET';
    if (!reading) {
      const wait = nextWrite - Date.now();
      if (wait > 0) await sleep(wait);
    }
    try {
      for (let attempt = 0; ; attempt++)
        try {
          return readAnswer(await send(agent, access, path, method, body));
        } catch (error) {
          // A command is never repeated: it may have been carried out already.
          const repeatable =
            reading &&
            attempt === 0 &&
            (error.status === 429 || ['ECONNRESET', 'EPIPE', 'TIMEOUT'].includes(error.code));
          if (!repeatable) throw error;
          await sleep(1000);
        }
    } catch (error) {
      const message = access.key
        ? String(error.message).replaceAll(access.key, '[key]')
        : error.message;
      throw new BridgeError(error.code ?? 'NETWORK', message, {
        status: error.status,
        type: error.type,
      });
    } finally {
      if (!reading) nextWrite = Date.now() + WRITE_GAP;
    }
  };
  return {
    id: access.id,
    v1: (path, method, body) => request(`/api/${access.key}/${path}`, method, body),
    v2: (path, method, body) => request(`/clip/v2/${path}`, method, body),
    request,
    close: () => agent.destroy(),
  };
}

// Who is at this address? Reads only public information, without a key.
export async function identify(ip, { port } = {}) {
  const { socket, pin, name } = await secureSocket({ ip, port });
  socket.destroy();
  const bridge = openBridge({ ip, port, pin });
  try {
    const info = await bridge.request('/api/config');
    if (!info.bridgeid || !info.modelid)
      throw new BridgeError('UNKNOWN', 'That address is not a Hue Bridge.');
    if (String(name).toLowerCase() !== String(info.bridgeid).toLowerCase())
      throw new BridgeError('CERTIFICATE', 'The certificate does not belong to that bridge.');
    if (info.modelid === 'BSB001')
      throw new BridgeError('UNKNOWN', 'The first, round Hue Bridge is not supported.');
    return { ip, ...(port ? { port } : {}), pin, id: info.bridgeid, name: info.name, model: info.modelid };
  } finally {
    bridge.close();
  }
}

// Hue's own lookup: it answers with the local address of bridges on this network.
export async function discover(get = fetch) {
  const response = await get('https://discovery.meethue.com/', {
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok)
    throw new BridgeError('DISCOVERY', `Hue's lookup answered with error ${response.status}.`);
  return (await response.json())
    .filter((b) => isHomeAddress(b.internalipaddress))
    .map((b) => ({ ip: b.internalipaddress, id: b.id }));
}

// Asks for a key until the round button on the bridge has been pressed.
export async function pair(found, { wait = 60000, onWaiting = () => {}, pause = sleep } = {}) {
  const bridge = openBridge(found);
  try {
    const end = Date.now() + wait;
    for (;;)
      try {
        const answer = await bridge.request('/api', 'POST', {
          devicetype: 'lumihue-components#computer',
        });
        const key = answer?.[0]?.success?.username;
        if (typeof key !== 'string' || !key)
          throw new BridgeError('ANSWER', 'The bridge did not hand out a key.');
        return { ...found, key };
      } catch (error) {
        if (error.type !== 101) throw error;
        if (Date.now() >= end)
          throw new BridgeError(
            'BUTTON',
            'The button was not pressed in time. Run "connect" again and press the round button on the bridge.',
          );
        onWaiting();
        await pause(2000);
      }
  } finally {
    bridge.close();
  }
}

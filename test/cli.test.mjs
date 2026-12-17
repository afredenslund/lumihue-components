// The whole way through: a bridge on https, pairing, and the real program.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BridgeError, discover, identify, isHomeAddress, openBridge, pair } from '../lib/bridge.mjs';
import { openStore } from '../lib/store.mjs';
import { settings } from './helpers.mjs';
import { KEY, SimulatedBridge } from './simulated-bridge.mjs';

const program = new URL('../bin/lumihue.mjs', import.meta.url).pathname;
let openssl = true;
try {
  execFileSync('openssl', ['version'], { stdio: 'ignore' });
} catch {
  openssl = false;
}

async function networkBridge(t, { name = 'simulated0000001' } = {}) {
  const folder = fs.mkdtempSync(join(os.tmpdir(), 'lumihue-cert-'));
  const make = (file) =>
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${name}`, '-keyout', join(folder, `${file}.key`), '-out', join(folder, `${file}.crt`)], { stdio: 'ignore' });
  make('a');
  const certificate = (file) => ({ key: fs.readFileSync(join(folder, `${file}.key`)), cert: fs.readFileSync(join(folder, `${file}.crt`)) });
  const sim = new SimulatedBridge(),
    seen = [];
  const server = https.createServer(certificate('a'), async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : undefined,
      answer = (value, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(value));
      };
    seen.push(`${req.method} ${req.url}`);
    if (req.url === '/api/config') return answer({ name: sim.name, bridgeid: sim.id, modelid: 'BSB002' });
    if (req.url === '/api' && req.method === 'POST')
      return answer(sim.button ? [{ success: { username: KEY } }] : [{ error: { type: 101, description: 'link button not pressed' } }]);
    if (req.url.startsWith('/clip/v2/')) {
      if (req.headers['hue-application-key'] !== KEY) return answer({ errors: [{ description: 'unauthorized' }] }, 403);
      return answer(sim.handleV2(req.method, req.url.slice('/clip/v2/'.length), body));
    }
    const [, , key, ...rest] = req.url.split('/');
    if (key !== KEY) return answer([{ error: { type: 1, description: 'unauthorized user' } }]);
    answer(sim.handle(req.method, rest.join('/'), body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    fs.rmSync(folder, { recursive: true, force: true });
  });
  return {
    sim,
    seen,
    port: server.address().port,
    newCertificate() {
      make('b');
      server.setSecureContext(certificate('b'));
      server.closeAllConnections();
    },
  };
}

test('only addresses in the home are accepted', () => {
  for (const ip of ['192.168.1.20', '10.0.0.5', '172.16.4.4']) assert.ok(isHomeAddress(ip));
  for (const ip of ['8.8.8.8', '172.32.0.1', '192.168.1.300', 'bridge.example', '', undefined, '127.0.0.1']) assert.ok(!isHomeAddress(ip));
});

test('discovery keeps only local addresses', async () => {
  const get = async () => ({ ok: true, json: async () => [{ id: 'a', internalipaddress: '192.168.1.9' }, { id: 'b', internalipaddress: '93.184.216.34' }] });
  assert.deepEqual(await discover(get), [{ ip: '192.168.1.9', id: 'a' }]);
});

test('pairing waits for the button, and the key is tied to the certificate', { skip: !openssl }, async (t) => {
  const net = await networkBridge(t),
    found = await identify('127.0.0.1', { port: net.port });
  assert.equal(found.name, 'Simulated bridge');
  await assert.rejects(pair(found, { wait: 0 }), /button was not pressed/);
  let asked = 0;
  const access = await pair(found, {
    onWaiting: () => asked++,
    pause: async () => {
      net.sim.button = asked >= 2;
    },
  });
  assert.equal(asked, 2);
  assert.equal(access.key, KEY);

  net.newCertificate();
  net.seen.length = 0;
  const bridge = openBridge(access);
  t.after(() => bridge.close());
  await assert.rejects(bridge.v1('lights'), (e) => e instanceof BridgeError && e.code === 'CERTIFICATE');
  assert.deepEqual(net.seen, [], 'nothing was sent, so the key was not shown');
});

test('a device with someone else\'s certificate is refused', { skip: !openssl }, async (t) => {
  const net = await networkBridge(t, { name: 'another' });
  await assert.rejects(identify('127.0.0.1', { port: net.port }), /does not belong/);
});

test('the program: rooms, draft, plan, install, status, remove', { skip: !openssl }, async (t) => {
  const net = await networkBridge(t),
    group = net.sim.addRoom('Living room');
  net.sim.addAutomation(group, { name: 'Living room motion' });
  const root = fs.mkdtempSync(join(os.tmpdir(), 'lumihue-home-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let everything = '';
  const run = (...args) =>
    new Promise((resolve) =>
      execFile(process.execPath, [program, ...args], { env: { ...process.env, LUMIHUE_HOME: join(root, 'private') } }, (error, stdout, stderr) => {
        everything += stdout + stderr;
        resolve({ code: error?.code ?? 0, out: stdout, err: stderr });
      }),
    );

  assert.match((await run()).out, /lumihue connect/);
  assert.match((await run('rooms')).err, /not connected/);
  assert.match((await run('connect', '8.8.8.8')).err, /must be a local one/);
  assert.equal((await run('explode')).code, 1);

  net.sim.button = true;
  openStore(join(root, 'private')).saveAccess(await pair(await identify('127.0.0.1', { port: net.port })));
  const rooms = JSON.parse((await run('rooms', '--json')).out);
  assert.deepEqual(rooms, [{ name: 'Living room', lights: 2, sensors: ['Living room sensor'], scenes: ['Morning', 'Day', 'Evening', 'Night'], installed: false }]);

  const draft = await run('draft', 'living room'),
    file = join(root, 'room.json');
  fs.writeFileSync(file, draft.out);
  const planned = await run('plan', file);
  assert.equal(planned.code, 0);
  assert.match(planned.out, /Ready to install/);
  const asked = await run('install', file);
  assert.match(asked.out, /run the same command with --yes/);
  assert.deepEqual(net.sim.log, [], 'nothing is changed without --yes');

  const done = await run('install', file, '--yes');
  assert.equal(done.code, 0, done.err);
  assert.match(done.out, /installed in Living room/);
  assert.match((await run('status')).out, /Living room: working/);
  assert.equal(JSON.parse((await run('status', '--json')).out)[0].rules, 42);

  fs.writeFileSync(file, JSON.stringify(settings({ room: 'Attic' })));
  assert.match((await run('plan', file)).err, /no room called "Attic"/);
  fs.writeFileSync(file, '{ not json');
  assert.match((await run('plan', file)).err, /not valid JSON/);

  assert.equal((await run('remove', 'Living room')).code, 1);
  assert.match((await run('remove', 'Living room', '--yes')).out, /Nothing of it is left/);
  assert.match((await run('status')).out, /No rooms/);
  assert.deepEqual(net.sim.d.rules, {});
  assert.ok(!everything.includes(KEY), 'the key is never printed');
});

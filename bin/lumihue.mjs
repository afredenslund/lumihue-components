#!/usr/bin/env node
// The command a person or their AI runs. Reading is free; anything that changes
// the bridge needs --yes.
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { BridgeError, discover, identify, isHomeAddress, openBridge, pair } from '../lib/bridge.mjs';
import { capture } from '../lib/snapshot.mjs';
import { openStore } from '../lib/store.mjs';
import { allStatus, installRoom, removeRoom, roomStatus } from '../components/adaptive-sensor/install.mjs';
import { describeChoices, describePlan, planRoom } from '../components/adaptive-sensor/plan.mjs';
import { installedGroups } from '../components/adaptive-sensor/read.mjs';
import { draftSettings, findRoom, readRoomFacts, roomsOf } from '../components/adaptive-sensor/room.mjs';

const HELP = `LumiHue components: light that runs on your own Hue Bridge.

  lumihue connect [address]      Connect this computer to your bridge
  lumihue rooms                  Show rooms with their sensors and scenes
  lumihue draft "<room>"         Print a settings file based on the room today
  lumihue plan <file>            Show what would happen. Changes nothing
  lumihue install <file> --yes   Put it on the bridge
  lumihue status                 Show what is installed and whether it works
  lumihue remove "<room>" --yes  Take it off and put the old setup back

Add --json to rooms, plan or status for machine-readable output.`;

class Stop extends Error {}
const print = (text = '') => process.stdout.write(`${text}\n`);
const say = (text) => process.stderr.write(`${text}\n`);

function readFile(path) {
  if (!path) throw new Stop('Which settings file? Example: lumihue plan living-room.json');
  let text;
  try {
    text = fs.readFileSync(path, 'utf8');
  } catch {
    throw new Stop(`The file ${path} could not be read.`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Stop(`The file ${path} is not valid JSON: ${error.message}`);
  }
}

async function connect(store, address) {
  if (address && !isHomeAddress(address))
    throw new Stop('The address must be a local one, like 192.168.1.20.');
  let ip = address;
  if (!ip) {
    say('Looking for a Hue Bridge on this network…');
    const found = await discover().catch(() => []);
    if (!found.length)
      throw new Stop(
        'No bridge was found. Find its address in the Hue app under Settings > My Hue System > your bridge, and run: lumihue connect <address>',
      );
    if (found.length > 1)
      throw new Stop(
        `More than one bridge was found. Choose one:\n${found.map((b) => `  lumihue connect ${b.ip}`).join('\n')}`,
      );
    ip = found[0].ip;
  }
  const bridge = await identify(ip),
    saved = store.access();
  if (saved?.id === bridge.id && saved.pin === bridge.pin) {
    const open = openBridge({ ...saved, ip });
    try {
      await open.v2('resource/bridge');
      store.saveAccess({ ...saved, ip });
      return print(`Already connected to ${bridge.name}.`);
    } catch (error) {
      if (error.code !== 'ACCESS') throw error;
    } finally {
      open.close();
    }
  }
  let asked = false;
  const access = await pair(bridge, {
    onWaiting: () => {
      if (!asked) say(`Found ${bridge.name}. Press the round button on it now. Waiting for one minute…`);
      asked = true;
    },
  });
  store.saveAccess(access);
  print(`Connected to ${bridge.name}. The key is kept in ${store.root} on this computer.`);
}

function showRooms(d) {
  return roomsOf(d).map(({ id, name }) => {
    const facts = readRoomFacts(d, id);
    return {
      name,
      lights: facts.lights.length,
      sensors: facts.motion.map((m) => m.name),
      scenes: facts.scenes.map((s) => s.name),
      installed: installedGroups(d).includes(id),
    };
  });
}

function showStatus(s) {
  const lines = [`${s.name}: ${s.working ? 'working' : 'needs attention'}`];
  if (s.phase) lines.push(`  Right now: ${s.phase}.`);
  if (s.waitingMinutes)
    lines.push(`  ${s.profile === 'night' ? 'Night' : 'Day'}, waiting time ${s.waitingMinutes} min.`);
  if (s.secondsLeft !== null && s.secondsLeft !== undefined)
    lines.push(`  ${Math.ceil(s.secondsLeft / 60)} min left of this step.`);
  if (s.choices) lines.push(...describeChoices(s.choices).map((x) => `  ${x}`));
  lines.push(...s.problems.map((p) => `  ! ${p}`));
  return lines.join('\n');
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        yes: { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    throw new Stop(`${error.message}\n\n${HELP}`);
  }
  const { values, positionals } = parsed,
    [command, target] = positionals;
  if (!command || values.help || command === 'help') return print(HELP);
  if (!['connect', 'rooms', 'draft', 'plan', 'install', 'status', 'remove'].includes(command))
    throw new Stop(`There is no command "${command}".\n\n${HELP}`);
  if (positionals.length > 2)
    throw new Stop('Too many words. Put a name with spaces in quotes, like "Living room".');
  const store = openStore();
  if (command === 'connect') return connect(store, target);

  // Read and check the file before contacting the bridge.
  const input = ['plan', 'install'].includes(command) ? readFile(target) : null;
  if (['draft', 'remove'].includes(command) && !target)
    throw new Stop(`Which room? Example: lumihue ${command} "Living room"`);
  const access = store.access();
  if (!access) throw new Stop('This computer is not connected to a bridge yet. Run: lumihue connect');
  const bridge = openBridge(access);
  try {
    if (command === 'remove') {
      if (!values.yes)
        throw new Stop(
          `This takes the adaptive sensor out of ${target} and puts the old setup back. Run it again with --yes.`,
        );
      const { notes } = await removeRoom({ bridge, store, room: target, say });
      print(`The adaptive sensor is removed from ${target}. Nothing of it is left on the bridge.`);
      for (const note of notes) print(`- ${note}`);
      return;
    }
    if (command === 'install') {
      if (!values.yes) {
        const plan = planRoom(await capture(bridge), input);
        print(describePlan(plan));
        if (plan.problems.length) process.exitCode = 1;
        else print('\nTo install it, run the same command with --yes.');
        return;
      }
      const { plan, d } = await installRoom({ bridge, store, input, say });
      print(`The adaptive sensor is installed in ${plan.facts.name}. It runs on the bridge; this computer can be off.`);
      return print(showStatus(roomStatus(d, plan.facts.id)));
    }
    const d = await capture(bridge);
    if (command === 'rooms') {
      const rooms = showRooms(d);
      if (values.json) return print(JSON.stringify(rooms, null, 2));
      for (const r of rooms)
        print(
          `${r.name}${r.installed ? ' (adaptive sensor installed)' : ''}\n  ${r.lights} lights\n  Motion sensors: ${r.sensors.join(', ') || 'none'}\n  Scenes: ${r.scenes.join(', ') || 'none'}`,
        );
    } else if (command === 'draft') {
      const facts = readRoomFacts(d, findRoom(d, target).id);
      print(JSON.stringify(draftSettings(d, facts), null, 2));
      if (!facts.motion.length) say(`Note: ${facts.name} has no Hue motion sensor.`);
    } else if (command === 'plan') {
      const plan = planRoom(d, input);
      if (values.json)
        print(
          JSON.stringify(
            {
              room: plan.facts.name,
              ready: plan.problems.length === 0,
              problems: plan.problems,
              warnings: plan.warnings,
              needs: plan.needs,
              free: plan.free,
              silences: plan.silence.map((a) => a.name),
              replaces: plan.replaces,
            },
            null,
            2,
          ),
        );
      else print(describePlan(plan));
      if (plan.problems.length) process.exitCode = 1;
    } else {
      const all = allStatus(d);
      if (values.json) print(JSON.stringify(all, null, 2));
      else print(all.map(showStatus).join('\n\n') || 'No rooms have the adaptive sensor yet.');
      if (all.some((s) => !s.working)) process.exitCode = 1;
    }
  } finally {
    bridge.close();
  }
}

main().catch((error) => {
  const network = ['ENOTFOUND', 'EHOSTUNREACH', 'ECONNREFUSED', 'ENETUNREACH', 'ETIMEDOUT', 'TIMEOUT', 'EHOSTDOWN'];
  say(
    error instanceof BridgeError && network.includes(error.code)
      ? `The bridge could not be reached. Is this computer on the same network? If the bridge has a new address, run: lumihue connect\n(${error.message})`
      : error.message,
  );
  process.exitCode = 1;
});

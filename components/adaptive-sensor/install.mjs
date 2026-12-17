// Puts a room on the bridge, changes it, and takes it off again.
// Every step can be undone, and only this component's own objects are deleted.
import { isDeepStrictEqual as same } from 'node:util';
import { capture, differences } from '../../lib/snapshot.mjs';
import { describePlan, listAddresses, planRoom } from './plan.mjs';
import { installedGroups, isInstalled, ownObjects, readRoom, RoomChanged } from './read.mjs';
import { findRoom, readRoomFacts, silenced } from './room.mjs';
import {
  MODELS,
  ROOT_DESCRIPTION,
  compileRules,
  compileTimes,
  helperSensors,
  linkObjects,
  lostName,
  prefixFor,
  snapshotName,
} from './rules.mjs';

const pauseFor = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const automationPath = (id) => `resource/behavior_instance/${id}`;
const automation = (d, id) =>
  d.resources.find((r) => r.type === 'behavior_instance' && r.id === id);

async function create(bridge, kind, body) {
  const answer = await bridge.v1(kind, 'POST', body),
    id = answer?.find?.((x) => x.success?.id)?.success.id;
  if (!id) throw Error(`The bridge did not confirm the new ${kind} entry "${body.name}".`);
  return String(id);
}
async function erase(bridge, kind, id) {
  try {
    await bridge.v1(`${kind}/${id}`, 'DELETE');
  } catch (error) {
    if (error.type !== 3) throw error; // Already gone.
  }
}

// Dimming, or light being put back: the wrong moment to take the rules away.
// With a lost sensor or rules switched off it would never pass, so then go ahead.
const BUSY = [2, 3, 5, 6];
function ensureCalm(d, group) {
  const own = ownObjects(d, group),
    helper = (kind) =>
      own.sensors.map((id) => d.sensors[id]).find((s) => s.modelid === MODELS[kind])?.state;
  if (
    BUSY.includes(helper('phase')?.status) &&
    helper('known')?.flag === true &&
    own.rules.every((id) => d.rules[id].status === 'enabled')
  )
    throw Error(
      'The light is dimmed as a warning right now. Move in the room, or try again in a few minutes.',
    );
}

// Rules that turn light off go first, then those that turn it on. The virtual
// sensors go last, because they are how the rest is recognised.
async function eraseOwn(bridge, d, group) {
  const own = ownObjects(d, group);
  const rank = (id) => {
    const name = d.rules[id].name.slice(prefixFor(group).length);
    return / off$/.test(name) ? 0 : / warn$/.test(name) ? 1 : / on \d+$/.test(name) ? 2 : 3;
  };
  for (const id of [...own.rules].sort((a, b) => rank(a) - rank(b)))
    await erase(bridge, 'rules', id);
  const roots = own.resourcelinks.filter(
    (id) => d.resourcelinks[id].description === ROOT_DESCRIPTION,
  );
  for (const id of [...roots, ...own.resourcelinks.filter((x) => !roots.includes(x))])
    await erase(bridge, 'resourcelinks', id);
  for (const id of own.scenes) await erase(bridge, 'scenes', id);
  for (const id of own.sensors) await erase(bridge, 'sensors', id);
}

// Puts Hue's own automation back, unless someone has changed it since.
async function restoreAutomations(bridge, d, originals) {
  const left = [];
  for (const { id, name, configuration } of originals) {
    const now = automation(d, id);
    if (!now) left.push(`"${name}" has been deleted in the Hue app.`);
    else if (same(now.configuration, configuration)) continue;
    else if (!same(now.configuration, silenced(configuration)))
      left.push(`"${name}" was changed in the Hue app and is left as it is now.`);
    else await bridge.v2(automationPath(id), 'PUT', { configuration });
  }
  return left;
}

function ensureUntouched(before, after, group, automations, stage) {
  const ignore = { automations };
  for (const kind of ['rules', 'sensors', 'scenes', 'resourcelinks'])
    ignore[kind] = [...ownObjects(before, group)[kind], ...ownObjects(after, group)[kind]];
  const changed = differences(before, after, { ignore });
  if (changed.length)
    throw Error(
      `Something else on the bridge changed ${stage}: ${changed.join(', ')}. If you were using the Hue app, wait a moment and try again.`,
    );
}

export async function installRoom({
  bridge,
  store,
  input,
  say = () => {},
  pause = pauseFor,
  now = () => new Date(),
}) {
  const before = await capture(bridge),
    plan = planRoom(before, input);
  if (plan.problems.length) throw Error(describePlan(plan));
  const group = plan.facts.id;
  ensureCalm(before, group);

  const at = now().toISOString(),
    saved = store.room(bridge.id, group);
  store.saveBackup(bridge.id, at, before);
  // The very first original wins; later it would only be our own silenced copy.
  const known = new Map((saved?.automations ?? []).map((a) => [a.id, a]));
  for (const a of plan.silence)
    known.set(a.id, { id: a.id, name: a.name, configuration: a.before });
  const originals = [...known.values()];
  store.saveRoom(bridge.id, group, { room: plan.facts.name, at, input, automations: originals });

  try {
    if (plan.replaces) {
      say('Taking the earlier version off the bridge…');
      await eraseOwn(bridge, before, group);
    }
    say(`Adding ${plan.needs.rules} rules, all switched off for now…`);
    const ids = {
      group,
      motion: plan.facts.motion.map((m) => m.id),
      ready: [],
      cover: [],
      quiet: [],
      lost: plan.facts.motion.map((_, i) => `pending-${i + 1}`),
      ...plan.scenes,
      ...(plan.limits ? { light: plan.light } : {}),
    };
    for (const { key, body } of helperSensors({
      group,
      motionCount: ids.motion.length,
      dark: !!plan.limits,
      tag: now().getTime().toString(36),
    })) {
      const id = await create(bridge, 'sensors', body),
        [kind, number] = key.split(' ');
      if (number) ids[kind].push(id);
      else ids[kind] = id;
    }
    ids.snapshot = await create(bridge, 'scenes', {
      name: snapshotName(group),
      type: 'LightScene',
      lights: plan.facts.lights,
      recycle: false,
    });
    const times = compileTimes(plan.settings),
      prefix = prefixFor(group),
      ruleIds = new Map();
    // The "found" rules point at the "lost" rules, so those need their ids first.
    const compiled = () => compileRules(ids, times, plan.limits);
    for (const [i] of ids.motion.entries()) {
      const name = prefix + lostName(i + 1),
        id = await create(
          bridge,
          'rules',
          compiled().find((r) => r.name === name),
        );
      ids.lost[i] = id;
      ruleIds.set(name, id);
    }
    const rules = compiled();
    for (const rule of rules)
      if (!ruleIds.has(rule.name)) ruleIds.set(rule.name, await create(bridge, 'rules', rule));
    const ordered = rules.map((r) => ruleIds.get(r.name)),
      addresses = listAddresses(ids, ordered),
      partIds = [];
    for (const part of linkObjects({ group, room: plan.facts.name, addresses }).parts)
      partIds.push(await create(bridge, 'resourcelinks', part));
    await create(
      bridge,
      'resourcelinks',
      linkObjects({ group, room: plan.facts.name, addresses, partIds }).root,
    );

    say('Checking every rule before anything is switched on…');
    let d = await capture(bridge);
    const staged = readRoom(d, group);
    if (staged.enabled !== false) throw Error('The new rules were not left switched off.');
    ensureUntouched(before, d, group, [], 'while the rules were added');

    say('Switching over…');
    for (const a of plan.silence)
      await bridge.v2(automationPath(a.id), 'PUT', { configuration: a.after });
    for (const id of ordered) await bridge.v1(`rules/${id}`, 'PUT', { status: 'enabled' });
    // Start from what the sensors say right now. A silent sensor stays unknown,
    // and then nothing is turned off until it has reported.
    d = await capture(bridge);
    if (ids.dark) {
      const level = d.sensors[ids.light].state.lightlevel;
      if (Number.isFinite(level))
        await bridge.v1(`sensors/${ids.dark}/state`, 'PUT', {
          flag: level < (plan.limits.low + plan.limits.high) / 2,
        });
    }
    for (const [i, id] of ids.motion.entries()) {
      const { config, state } = d.sensors[id];
      if (config.on && config.reachable && typeof state.presence === 'boolean')
        await bridge.v1(`sensors/${ids.ready[i]}/state`, 'PUT', { flag: true });
    }
    await pause(1500);

    d = await capture(bridge);
    const active = readRoom(d, group);
    if (active.enabled !== true) throw Error('Not every rule was switched on.');
    for (const a of plan.silence)
      if (!same(automation(d, a.id)?.configuration, a.after))
        throw Error(`The Hue automation "${a.name}" did not accept the change.`);
    ensureUntouched(before, d, group, plan.silence.map((a) => a.id), 'during the installation');
    return { plan, room: active, d };
  } catch (error) {
    say('Something went wrong. Putting everything back…');
    try {
      const d = await capture(bridge);
      await eraseOwn(bridge, d, group);
      await restoreAutomations(bridge, d, originals);
      if (isInstalled(ownObjects(await capture(bridge), group))) throw Error('parts are left');
      store.forgetRoom(bridge.id, group);
    } catch (second) {
      throw Error(
        `${error.message}\nThe clean-up did not finish either (${second.message}). Run: lumihue remove "${plan.facts.name}" --yes`,
      );
    }
    throw Error(
      `${error.message}\nThe room is back to ${plan.replaces ? 'how it was before this component was installed' : 'how it was'}.`,
    );
  }
}

export async function removeRoom({ bridge, store, room, say = () => {} }) {
  const before = await capture(bridge);
  let group;
  try {
    group = findRoom(before, room).id;
  } catch (error) {
    // The room itself may have been deleted in the Hue app.
    group = installedGroups(before).find(
      (id) => store.room(bridge.id, id)?.room.toLowerCase() === room.trim().toLowerCase(),
    );
    if (!group) throw error;
  }
  if (!isInstalled(ownObjects(before, group)))
    throw Error(`There is no adaptive sensor in ${room}.`);
  ensureCalm(before, group);
  const originals = store.room(bridge.id, group)?.automations;
  store.saveBackup(bridge.id, new Date().toISOString(), before);
  say('Taking the rules off the bridge…');
  await eraseOwn(bridge, before, group);
  const notes = await restoreAutomations(bridge, before, originals ?? []);
  if (!originals && before.groups[group]) {
    const silent = readRoomFacts(before, group).automations.filter((a) => a.silent);
    for (const a of silent)
      notes.push(
        `"${a.name}" does nothing now, and its original settings are not on this computer. Set it up again in the Hue app.`,
      );
  }
  const after = await capture(bridge);
  if (isInstalled(ownObjects(after, group)))
    throw Error('Some parts are still on the bridge. Run the same command again.');
  ensureUntouched(before, after, group, (originals ?? []).map((a) => a.id), 'meanwhile');
  store.forgetRoom(bridge.id, group);
  return { group, notes };
}

const PHASES = {
  0: 'in use',
  1: 'counting down',
  2: 'about to dim',
  3: 'dimmed as a warning',
  4: 'turned off; activity still brings it back',
  5: 'bringing the light back',
  6: 'bringing the light back',
  7: 'turned off by someone; waiting for new activity',
};

export function roomStatus(d, group) {
  const name = d.groups[group]?.name ?? `room ${group}`;
  let room;
  try {
    room = readRoom(d, group);
  } catch (error) {
    if (!(error instanceof RoomChanged)) throw error;
    return { group, name, working: false, problems: [error.message] };
  }
  const problems = [];
  if (room.enabled !== true) problems.push('Some rules are switched off.');
  const facts = readRoomFacts(d, group);
  for (const id of room.lost)
    problems.push(
      `${facts.motion.find((m) => m.id === id)?.name ?? `Sensor ${id}`} has not reported. The light is not turned off automatically until it does.`,
    );
  if (!same([...room.ids.motion].sort(), facts.motion.map((m) => m.id).sort()))
    problems.push('The sensors in the room have changed. Install again to include them.');
  const saved = d.scenes[room.ids.snapshot].lights;
  if (!same([...saved].sort(), [...facts.lights].sort()))
    problems.push('The lights in the room have changed. Install again to include them.');
  for (const a of facts.automations.filter((x) => !x.silent))
    problems.push(`The Hue automation "${a.name}" controls the room at the same time.`);

  const active = room.profile === 2 ? room.choices.night : room.choices.day,
    total = active.steps[Math.min(room.level, active.steps.length - 1)],
    age = (Date.parse(`${d.config.UTC}Z`) - Date.parse(`${room.phaseSince}Z`)) / 1000,
    left = { 1: total - age, 3: active.warning - age, 4: active.undo - age }[room.phase];
  return {
    group,
    name,
    working: room.enabled === true && problems.length === 0,
    phase: room.phase === 0 && room.profile === 0 ? 'waiting for activity' : PHASES[room.phase],
    profile: { 1: 'day', 2: 'night' }[room.profile] ?? null,
    waitingMinutes: room.profile ? total / 60 : null,
    secondsLeft: Number.isFinite(left) ? Math.max(0, Math.round(left)) : null,
    dark: room.dark,
    choices: room.choices,
    rules: room.ruleIds.length,
    problems,
  };
}
export const allStatus = (d) => installedGroups(d).map((group) => roomStatus(d, group));

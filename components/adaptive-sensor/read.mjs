// Recognises an installed room from the bridge alone, down to the last rule.
import { isDeepStrictEqual as same } from 'node:util';
import {
  MODELS,
  PART_DESCRIPTION,
  ROOT_DESCRIPTION,
  compileRules,
  compileTimes,
  lostName,
  prefixFor,
  snapshotName,
} from './rules.mjs';
import { LIGHT_MARGIN, luxFromLevel } from './settings.mjs';

export function installedGroups(d) {
  const groups = Object.values(d.resourcelinks)
    .filter((l) => l.description === ROOT_DESCRIPTION)
    .map((l) => l.links.find((x) => x.startsWith('/groups/'))?.split('/')[2]);
  // Also after an interrupted installation, before the list was written.
  for (const s of Object.values(d.sensors)) {
    const match = /^las1-([^-]+)-/.exec(s.uniqueid ?? '');
    if (match && s.manufacturername === 'LumiHue') groups.push(match[1]);
  }
  return [...new Set(groups.filter(Boolean))];
}

// Everything this component has put on the bridge for one room. Names alone are
// not enough: a rule must also use one of the room's own virtual sensors.
export function ownObjects(d, group) {
  const prefix = prefixFor(group);
  const sensors = Object.keys(d.sensors).filter(
    (id) =>
      d.sensors[id].manufacturername === 'LumiHue' &&
      d.sensors[id].uniqueid?.startsWith(`las1-${group}-`),
  );
  const uses = (r) => {
    const text = JSON.stringify([r.conditions, r.actions]);
    return sensors.some((id) => text.includes(`"/sensors/${id}/`));
  };
  return {
    sensors,
    rules: Object.keys(d.rules).filter(
      (id) => d.rules[id].name.startsWith(prefix) && uses(d.rules[id]),
    ),
    scenes: Object.keys(d.scenes).filter(
      (id) => d.scenes[id].type === 'LightScene' && d.scenes[id].name === snapshotName(group),
    ),
    resourcelinks: Object.keys(d.resourcelinks).filter(
      (id) =>
        [ROOT_DESCRIPTION, PART_DESCRIPTION].includes(d.resourcelinks[id].description) &&
        d.resourcelinks[id].name.startsWith(prefix),
    ),
  };
}
export const isInstalled = (own) => Object.values(own).some((list) => list.length > 0);

export class RoomChanged extends Error {}
const ensure = (ok, message) => {
  if (!ok) throw new RoomChanged(message);
};

// Rebuilds the choices from the rules and compares every rule with the result.
export function readRoom(d, group) {
  const own = ownObjects(d, group),
    prefix = prefixFor(group);
  ensure(d.groups[group], 'The room no longer exists.');
  const named = new Map();
  for (const id of own.rules) {
    const name = d.rules[id].name.slice(prefix.length);
    ensure(!named.has(name), `The rule "${name}" exists twice.`);
    named.set(name, id);
  }
  const rule = (name) => {
    ensure(named.has(name), `The rule "${name}" is missing.`);
    return d.rules[named.get(name)];
  };
  const helpers = (kind) =>
    own.sensors
      .filter((id) => d.sensors[id].modelid === MODELS[kind])
      .sort(
        (a, b) =>
          Number(d.sensors[a].name.split(' ').at(-1)) - Number(d.sensors[b].name.split(' ').at(-1)),
      );
  const helper = (kind) => {
    const found = helpers(kind);
    ensure(found.length === 1, `The virtual sensor "${kind}" is missing.`);
    return found[0];
  };
  const age = (name) => {
    const value = rule(name).conditions.find((c) => c.operator === 'ddx')?.value;
    const match = /^PT(\d\d):(\d\d):(\d\d)$/.exec(value ?? '');
    ensure(match, `The rule "${name}" has lost its time.`);
    return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  };
  const period = (name) => {
    const c = rule(name).conditions.find((x) => x.address === '/config/localtime'),
      match = /^T(\d\d:\d\d):00\/T(\d\d:\d\d):00$/.exec(c?.value ?? '');
    ensure(match, `The rule "${name}" has lost its time of day.`);
    return c.operator === 'in' ? [match[1], match[2]] : [match[2], match[1]];
  };
  const sceneOf = (name) => {
    const id = rule(name).actions.find((a) => a.body?.scene)?.body.scene;
    ensure(d.scenes[id], `The scene used by "${name}" has been deleted.`);
    return id;
  };
  const count = (pattern) => [...named.keys()].filter((name) => pattern.test(name)).length;
  const timing = (letter) => {
    const warning = age(`${letter} off`),
      steps = Array.from(
        { length: count(new RegExp(`^${letter} save light \\d+$`)) },
        (_, i) => age(`${letter} save light ${i + 1}`) + warning + 1,
      );
    while (steps.length > 1 && steps.at(-1) === steps.at(-2)) steps.pop();
    return { steps, warning, undo: age(`${letter} undo end`) };
  };

  const ready = helpers('ready'),
    dayNames = Array.from({ length: count(/^day on \d+$/) }, (_, i) => `day on ${i + 1}`),
    motion = ready.map((_, i) =>
      rule(lostName(i + 1)).conditions[1]?.address.split('/')[2],
    );
  ensure(own.scenes.length === 1, 'The saved light is missing.');
  const limits = named.has('dark')
    ? {
        low: Number(rule('dark').conditions[0].value),
        high: Number(rule('bright').conditions[0].value),
      }
    : null;
  const ids = {
    group,
    motion,
    phase: helper('phase'),
    level: helper('level'),
    profile: helper('profile'),
    known: helper('known'),
    ready,
    cover: helpers('cover'),
    quiet: helpers('quiet'),
    snapshot: own.scenes[0],
    dayScenes: dayNames.map(sceneOf),
    nightScene: sceneOf('night on 1'),
    lost: ready.map((_, i) => named.get(lostName(i + 1))),
    ...(limits
      ? { dark: helper('dark'), light: rule('dark').conditions[0].address.split('/')[2] }
      : {}),
  };
  const [dayFrom, nightFrom] = period('day begins');
  const choices = {
    day: {
      from: dayFrom,
      ...timing('D'),
      scenes: dayNames.map((name, i) => ({
        from: period(name)[0],
        scene: d.scenes[ids.dayScenes[i]].name,
      })),
    },
    night: { from: nightFrom, ...timing('N'), scene: d.scenes[ids.nightScene].name },
    onlyWhenDark: limits
      ? { belowLux: Math.round(luxFromLevel(limits.low) * 10) / 10 }
      : null,
  };
  ensure(!limits || limits.high === limits.low + LIGHT_MARGIN, 'The light limit was changed.');

  let expected;
  try {
    expected = compileRules(ids, compileTimes(choices), limits);
  } catch (error) {
    throw new RoomChanged(error.message);
  }
  for (const wanted of expected) {
    const found = rule(wanted.name.slice(prefix.length));
    ensure(
      same(found.conditions, wanted.conditions) && same(found.actions, wanted.actions),
      `The rule "${found.name}" was changed.`,
    );
  }
  ensure(named.size === expected.length, 'There are rules that do not belong to the room.');
  const roots = own.resourcelinks.filter(
      (id) => d.resourcelinks[id].description === ROOT_DESCRIPTION,
    ),
    listed = new Set(own.resourcelinks.flatMap((id) => d.resourcelinks[id].links));
  ensure(roots.length === 1, 'The list of parts is missing.');
  for (const address of [
    `/groups/${group}`,
    `/scenes/${ids.snapshot}`,
    ...own.sensors.map((id) => `/sensors/${id}`),
    ...own.rules.map((id) => `/rules/${id}`),
  ])
    ensure(listed.has(address), `${address} is missing from the list of parts.`);

  const states = new Set(own.rules.map((id) => d.rules[id].status));
  return {
    group,
    ids,
    choices,
    ruleIds: own.rules,
    enabled: states.size === 1 ? states.has('enabled') : null,
    phase: d.sensors[ids.phase].state.status,
    phaseSince: d.sensors[ids.phase].state.lastupdated,
    level: d.sensors[ids.level].state.status,
    profile: d.sensors[ids.profile].state.status,
    known: d.sensors[ids.known].state.flag,
    lost: ids.ready
      .map((id, i) => (d.sensors[id].state.flag === true ? null : motion[i]))
      .filter(Boolean),
    dark: ids.dark ? d.sensors[ids.dark].state.flag : null,
  };
}

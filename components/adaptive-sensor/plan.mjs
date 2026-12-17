// Works out what an installation would do, without changing anything.
import {
  ROOT_DESCRIPTION,
  compileRules,
  compileTimes,
  helperCounts,
  helperSensors,
  linkObjects,
} from './rules.mjs';
import { lightLimits, luxFromLevel, readSettings } from './settings.mjs';
import {
  competingRules,
  findRoom,
  findScene,
  findSensor,
  readRoomFacts,
  silenced,
} from './room.mjs';
import { isInstalled, ownObjects } from './read.mjs';

// Stand-in ids until the bridge has handed out real ones.
export function placeholderIds(motionCount, dark) {
  const counts = helperCounts(motionCount),
    list = (kind) => Array.from({ length: counts[kind] }, (_, i) => `new-${kind}-${i + 1}`);
  return {
    phase: 'new-phase',
    level: 'new-level',
    profile: 'new-profile',
    known: 'new-known',
    ...(dark ? { dark: 'new-dark' } : {}),
    ready: list('ready'),
    cover: list('cover'),
    quiet: list('quiet'),
    snapshot: 'new-snapshot',
    lost: Array.from({ length: motionCount }, (_, i) => `new-lost-${i + 1}`),
  };
}

// The addresses listed on the bridge as belonging to the room.
export const listAddresses = (ids, ruleIds) => [
  ...[
    ids.phase,
    ids.level,
    ids.profile,
    ids.known,
    ...(ids.dark ? [ids.dark] : []),
    ...ids.ready,
    ...ids.cover,
    ...ids.quiet,
    ...ids.motion,
    ...(ids.light ? [ids.light] : []),
  ].map((id) => `/sensors/${id}`),
  `/scenes/${ids.snapshot}`,
  ...ruleIds.map((id) => `/rules/${id}`),
];

export function planRoom(d, input) {
  const settings = readSettings(input),
    room = findRoom(d, settings.room),
    facts = readRoomFacts(d, room.id),
    own = ownObjects(d, room.id),
    problems = [],
    warnings = [];

  if (!facts.motion.length) problems.push(`${facts.name} has no Hue motion sensor.`);
  if (!facts.lights.length) problems.push(`${facts.name} has no lights.`);
  if (facts.otherPresence.length)
    problems.push(`${facts.name} has a presence sensor of a kind this component does not know.`);
  if (facts.motion.length && facts.presence === undefined)
    problems.push('The bridge does not report activity for the whole room, which is needed here.');
  for (const m of facts.motion) {
    const { config } = d.sensors[m.id];
    if (config.on !== true)
      warnings.push(`${m.name} is turned off. The light stays under your control until it is on.`);
    else if (config.reachable !== true)
      warnings.push(`${m.name} has no contact. The light stays under your control until it reports.`);
  }

  let light = null,
    limits = null;
  if (settings.onlyWhenDark && facts.motion.length) {
    light = settings.lightSensor
      ? findSensor(facts, settings.lightSensor).light
      : facts.motion.find((m) => m.light)?.light;
    if (!light)
      problems.push(
        `No light sensor was found in ${facts.name}. Use "onlyWhenDark": false to turn on at any light.`,
      );
    else limits = lightLimits(settings.onlyWhenDark.belowLux);
  }
  const scenes = {
    dayScenes: settings.day.scenes.map((s) => findScene(facts, s.scene).id),
    nightScene: findScene(facts, settings.night.scene).id,
  };

  const automations = facts.automations.filter((a) => a.problem || !a.silent);
  for (const a of automations.filter((x) => x.problem))
    problems.push(
      `The Hue automation "${a.name}" also controls this room, but ${a.problem}. Change or delete it in the Hue app first.`,
    );
  for (const name of competingRules(d, facts, (id) => own.rules.includes(id)))
    problems.push(`The bridge rule "${name}" already controls this room with the same sensor.`);
  for (const link of Object.values(d.resourcelinks))
    if (
      link.description?.startsWith('LumiHue') &&
      link.description !== ROOT_DESCRIPTION &&
      link.links?.includes(`/groups/${room.id}`)
    )
      problems.push(`${facts.name} is already controlled by LumiHue ("${link.name}").`);
  for (const name of facts.others)
    warnings.push(`"${name}" can also change the light in this room. It is left as it is.`);

  let needs = null,
    free = null;
  if (facts.motion.length) {
    const ids = {
        group: room.id,
        motion: facts.motion.map((m) => m.id),
        ...(light && limits ? { light } : {}),
        ...placeholderIds(facts.motion.length, !!limits),
        ...scenes,
      },
      rules = compileRules(ids, compileTimes(settings), limits),
      sum = (list, key) => list.reduce((n, r) => n + r[key].length, 0),
      { parts } = linkObjects({
        group: room.id,
        room: facts.name,
        addresses: listAddresses(ids, rules.map((r) => r.name)),
      });
    needs = {
      rules: rules.length,
      conditions: sum(rules, 'conditions'),
      actions: sum(rules, 'actions'),
      sensors: helperSensors({
        group: room.id,
        motionCount: facts.motion.length,
        dark: !!limits,
        tag: 'x',
      }).length,
      scenes: 1,
      resourcelinks: 1 + parts.length,
    };
    // Changing an installed room gives its places back first.
    const mine = own.rules.map((id) => d.rules[id]),
      caps = d.capabilities ?? {};
    free = {
      rules: caps.rules?.available + mine.length,
      conditions: caps.rules?.conditions?.available + sum(mine, 'conditions'),
      actions: caps.rules?.actions?.available + sum(mine, 'actions'),
      sensors: (caps.sensors?.clip?.available ?? caps.sensors?.available) + own.sensors.length,
      scenes: caps.scenes?.available + own.scenes.length,
      resourcelinks: caps.resourcelinks?.available + own.resourcelinks.length,
    };
    for (const [kind, need] of Object.entries(needs))
      if (!(free[kind] >= need))
        problems.push(
          Number.isFinite(free[kind])
            ? `The bridge has room for ${free[kind]} more ${kind}, but ${need} are needed.`
            : `The bridge does not say how many ${kind} there is room for.`,
        );
  }
  return {
    settings,
    facts,
    light,
    limits,
    scenes,
    needs,
    free,
    problems,
    warnings,
    silence: automations
      .filter((a) => !a.problem)
      .map((a) => ({
        id: a.id,
        name: a.name,
        before: a.configuration,
        after: silenced(a.configuration),
      })),
    replaces: isInstalled(own),
  };
}

const minutes = (seconds) => {
  const n = Math.round((seconds / 60) * 100) / 100;
  return `${n} min`;
};
const list = (steps) => `${steps.map((s) => Math.round((s / 60) * 100) / 100).join(' → ')} min`;

export function describeChoices({ day, night, onlyWhenDark }) {
  const part = (name, x, until) =>
    `${name} ${x.from}–${until}: turns off after ${list(x.steps)} without activity. ` +
    `The last ${minutes(x.warning)} are dimmed as a warning, and for ${minutes(x.undo)} after it goes out any activity brings the light back.`;
  return [
    part('Day', day, night.from),
    part('Night', night, day.from),
    `Scenes: ${[...day.scenes, { from: night.from, scene: night.scene }].map((s) => `${s.from} "${s.scene}"`).join(', ')}.`,
    onlyWhenDark
      ? `Turns on only when the room is darker than about ${Math.round(onlyWhenDark.belowLux)} lux.`
      : 'Turns on no matter how light the room is.',
  ];
}

export function describePlan(plan) {
  const { facts, needs, free, settings } = plan,
    lines = [`Adaptive sensor in ${facts.name}`, ''];
  lines.push(
    `Sensors: ${facts.motion.map((m) => m.name).join(', ') || 'none'}. Lights: ${facts.lights.length}.`,
    ...describeChoices(settings),
    '',
    'On the bridge:',
  );
  if (plan.replaces) lines.push('- The adaptive sensor already in this room is replaced.');
  if (needs)
    lines.push(
      `- Adds ${needs.rules} rules (room for ${free.rules}), ${needs.sensors} virtual sensors, 1 saved light and ${needs.resourcelinks} lists.`,
    );
  for (const a of plan.silence)
    lines.push(
      `- "${a.name}" from the Hue app stops changing the light. A copy is kept, and removing this component puts it back.`,
    );
  lines.push('- Your scenes, switches, other rooms and sensor settings are not changed.');
  if (plan.warnings.length) lines.push('', 'Worth knowing:', ...plan.warnings.map((w) => `- ${w}`));
  if (plan.problems.length)
    lines.push('', 'This has to be solved first:', ...plan.problems.map((p) => `- ${p}`));
  else lines.push('', 'Ready to install. Nothing has been changed yet.');
  return lines.join('\n');
}

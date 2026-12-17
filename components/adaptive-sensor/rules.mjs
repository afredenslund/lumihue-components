// Turns a room's choices into rules that the Hue Bridge runs by itself.
// Pure: nothing in this file talks to a bridge.
//
// The room is a small state machine kept in virtual sensors on the bridge:
//   phase    0 in use        1 counting down     2 saving the light
//            3 dimmed        4 turned off, can be undone
//            5 undo asked    6 putting light back 7 turned off by someone
//   level    which waiting time applies (0 = the shortest)
//   profile  0 none          1 day               2 night
//   known    every motion sensor has reported since it was last lost
//   dark     it is dark enough to turn the light on (optional)
// All timing is the age of the phase sensor's `lastupdated`.

export const ROOT_DESCRIPTION = 'LumiHue adaptive sensor v1';
export const PART_DESCRIPTION = 'LumiHue adaptive sensor v1 part';
export const MODELS = Object.freeze({
  phase: 'LHASPhase1',
  level: 'LHASLevel1',
  profile: 'LHASProfile1',
  known: 'LHASKnown1',
  dark: 'LHASDark1',
  ready: 'LHASReady1',
  cover: 'LHASCover1',
  quiet: 'LHASQuiet1',
});
export const MAX_CONDITIONS = 8;
export const MAX_ACTIONS = 8;
export const MAX_NAME_BYTES = 32;
export const MAX_LINKS = 64;

// About 15 %. Enough to notice, not enough to leave you in the dark.
const WARNING_DIM = -38;

export const prefixFor = (group) => `LA${group} `;

// Rules take at most eight conditions, so many sensors are joined four at a time.
export function joinTree(count) {
  if (!Number.isSafeInteger(count) || count < 1)
    throw Error('The room needs at least one motion sensor.');
  const nodes = [];
  let children = Array.from({ length: count }, (_, leaf) => ({ leaf }));
  do {
    const next = [];
    for (let i = 0; i < children.length; i += 4) {
      next.push({ node: nodes.length });
      nodes.push(children.slice(i, i + 4));
    }
    children = next;
  } while (children.length > 1);
  return nodes;
}

// How many virtual sensors a room needs of each kind.
export function helperCounts(motionCount) {
  const nodes = joinTree(motionCount).length;
  return {
    ready: motionCount,
    cover: nodes - 1, // the last node is `known`
    quiet: motionCount > 2 ? nodes : 0,
  };
}

const condition = (address, operator, value) => ({
  address,
  operator,
  ...(value === undefined ? {} : { value: String(value) }),
});
const put = (address, body) => ({ address, method: 'PUT', body });

export function duration(seconds) {
  const two = (n) => String(n).padStart(2, '0');
  return `PT${two(Math.floor(seconds / 3600))}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`;
}
// A period that crosses midnight is written as "not in" the rest of the day.
export function during(from, to) {
  return from < to
    ? condition('/config/localtime', 'in', `T${from}:00/T${to}:00`)
    : condition('/config/localtime', 'not in', `T${to}:00/T${from}:00`);
}

// `ids` names the room's own objects on the bridge:
//   group, motion[], phase, level, profile, known, ready[], cover[], quiet[],
//   snapshot, dayScenes[], nightScene, lost[] (rule ids), dark?, light?
// `times` is { day: {from, steps, warning, undo, sceneTimes[]}, night: {...} }.
export function compileRules(ids, times, limits = null) {
  const { group, motion, phase, level, profile, known, snapshot } = ids;
  const counts = helperCounts(motion.length);
  for (const kind of ['ready', 'cover', 'quiet'])
    if (ids[kind].length !== counts[kind])
      throw Error(`The room needs ${counts[kind]} "${kind}" helpers.`);
  if (ids.lost.length !== motion.length) throw Error('One "lost" rule id per sensor is needed.');
  if (!!limits !== !!(ids.dark && ids.light))
    throw Error('A light limit needs both a light sensor and a helper.');
  const own = [phase, level, profile, known, ids.dark, ...ids.ready, ...ids.cover, ...ids.quiet]
    .filter((id) => id !== undefined)
    .concat(motion, ids.light ?? []);
  if (new Set(own).size !== own.length) throw Error('Every helper must be its own sensor.');

  const prefix = prefixFor(group);
  const state = (id, key) => `/sensors/${id}/state/${key}`;
  const is = (id, n) => condition(state(id, 'status'), 'eq', n);
  const above = (id, n) => condition(state(id, 'status'), 'gt', n);
  const below = (id, n) => condition(state(id, 'status'), 'lt', n);
  const flagIs = (id, value) => condition(state(id, 'flag'), 'eq', value);
  const set = (id, status) => put(`/sensors/${id}/state`, { status });
  const flag = (id, value) => put(`/sensors/${id}/state`, { flag: value });
  const aged = (seconds) =>
    condition(state(phase, 'lastupdated'), 'ddx', duration(seconds));
  const light = (body) => put(`/groups/${group}/action`, body);

  const on = condition(`/sensors/${phase}/config/on`, 'eq', true);
  const anyOn = `/groups/${group}/state/any_on`;
  const presence = `/groups/${group}/presence/state/presence`;
  const lit = condition(anyOn, 'eq', true),
    unlit = condition(anyOn, 'eq', false);
  const someone = condition(presence, 'eq', true),
    someoneNew = condition(presence, 'dx');
  const certain = flagIs(known, true);
  const active = above(profile, 0);
  // Few sensors are read one by one; many go through the tree and the room's own
  // signal, so a sensor that has just seen someone always wins over the tree.
  const quiet =
    motion.length <= 2
      ? motion.map((id) => condition(state(id, 'presence'), 'eq', false))
      : [flagIs(ids.quiet.at(-1), true), condition(presence, 'eq', false)];

  const rules = [];
  const rule = (name, conditions, actions) =>
    rules.push({ name: prefix + name, status: 'disabled', recycle: false, conditions, actions });

  // --- Counting down, warning and turning off ---------------------------------
  rule('start quiet', [on, active, certain, is(phase, 0), ...quiet, lit], [set(phase, 1)]);

  const countdown = (letter, number, { steps, warning }) => {
    const gate = [on, is(profile, number), certain];
    steps.forEach((total, i) =>
      rule(
        `${letter} save light ${i + 1}`,
        [...gate, is(phase, 1), is(level, i), ...quiet, aged(total - warning - 1)],
        [
          put(`/scenes/${snapshot}`, { storelightstate: true, transitiontime: 2 }),
          set(phase, 2),
        ],
      ),
    );
    rule(
      `${letter} warn`,
      [...gate, is(phase, 2), ...quiet, lit, aged(1)],
      [light({ bri_inc: WARNING_DIM, transitiontime: 2 }), set(phase, 3)],
    );
    // The phase is written first: the light going out must already count as ours.
    rule(
      `${letter} off`,
      [...gate, is(phase, 3), ...quiet, lit, aged(warning)],
      [set(phase, 4), light({ on: false })],
    );
  };
  const undoEnd = (letter, number, { undo }) =>
    rule(
      `${letter} undo end`,
      [on, is(profile, number), is(phase, 4), aged(undo)],
      [set(level, 0), set(profile, 0), set(phase, 0)],
    );
  countdown('D', 1, times.day);

  // --- Someone is still here ----------------------------------------------------
  rule('activity', [on, active, above(phase, 0), below(phase, 3), someone], [set(phase, 0)]);
  rule(
    'undo by motion',
    [on, active, certain, above(phase, 2), below(phase, 5), someone, someoneNew],
    [set(phase, 5)],
  );
  rule(
    'undo by light',
    [on, active, certain, is(phase, 4), lit, condition(anyOn, 'dx')],
    [set(phase, 5)],
  );
  // Leave the phase before raising the level. The bridge evaluates each write on
  // its own, so the other order would climb several levels at once.
  for (let i = 0; i < times.day.steps.length - 1; i++)
    rule(
      `longer ${i + 1}`,
      [on, active, certain, is(phase, 5), is(level, i)],
      [set(phase, 6), set(level, i + 1)],
    );
  rule(
    'light back',
    [on, active, certain, above(phase, 4), below(phase, 7), aged(1)],
    [light({ scene: snapshot, transitiontime: 2 }), set(phase, 0)],
  );
  undoEnd('D', 1, times.day);

  // --- Someone turned the light off ---------------------------------------------
  // Switch, app or voice: the light going out is the signal, so any will do.
  const stop = [set(profile, 0), set(phase, 7), set(level, 0)];
  for (const [name, address] of [
    ['room', anyOn],
    ['home', '/groups/0/state/any_on'],
  ])
    for (const [when, guard] of [
      ['early', below(phase, 4)],
      ['late', above(phase, 4)],
    ])
      rule(
        `${name} off ${when}`,
        [on, guard, condition(address, 'eq', false), condition(address, 'dx')],
        stop,
      );
  rule('new activity', [on, certain, is(phase, 7), someone, someoneNew], [set(phase, 0)]);

  countdown('N', 2, times.night);
  undoEnd('N', 2, times.night);

  // --- Choosing day or night ----------------------------------------------------
  // Only when nothing is running, so a running countdown never changes pace.
  const choose = (name, number, period, scenes) => {
    rule(
      `${name} begins`,
      [on, is(profile, 0), certain, below(phase, 7), lit, period],
      [set(level, 0), set(profile, number)],
    );
    scenes.forEach(({ scene, time }, i) =>
      rule(
        `${name} on ${i + 1}`,
        [
          on,
          is(profile, 0),
          certain,
          unlit,
          time,
          someone,
          someoneNew,
          ...(limits ? [flagIs(ids.dark, true)] : []),
        ],
        [
          set(level, 0),
          set(profile, number),
          set(phase, 0),
          light({ scene, transitiontime: 2 }),
        ],
      ),
    );
  };
  const starts = times.day.sceneTimes;
  choose(
    'day',
    1,
    during(times.day.from, times.night.from),
    starts.map((from, i) => ({
      scene: ids.dayScenes[i],
      time: during(from, starts[i + 1] ?? times.night.from),
    })),
  );
  const night = during(times.night.from, times.day.from);
  choose('night', 2, night, [{ scene: ids.nightScene, time: night }]);

  // --- Never turn off on old information ----------------------------------------
  // Leave the countdown when a sensor is lost, not when it returns: by then the
  // time is long up, and turning off could come before starting over.
  const changes = condition(state(known, 'flag'), 'dx'),
    unknown = flagIs(known, false);
  rule('unknown early', [on, unknown, changes, below(phase, 3)], [set(phase, 0)]);
  rule('unknown dimmed', [on, unknown, changes, is(phase, 3)], [set(phase, 6)]);
  rule('known back', [on, certain, changes, is(phase, 6)], [set(phase, 6)]);

  // A false leaf also clears the root directly, so turning off never waits for
  // the rest of the tree to catch up.
  const join = (letter, nodes, leaves, outputs) => {
    const root = outputs.at(-1);
    nodes.forEach((children, n) => {
      const inputs = children.map((child) =>
        child.leaf === undefined
          ? { address: state(outputs[child.node], 'flag'), yes: true, no: false }
          : leaves[child.leaf],
      );
      rule(
        `${letter}${n + 1} yes`,
        inputs.map((x) => condition(x.address, 'eq', x.yes)),
        [flag(outputs[n], true)],
      );
      inputs.forEach((x, i) =>
        rule(
          `${letter}${n + 1} no ${i + 1}`,
          [condition(x.address, 'eq', x.no)],
          [flag(outputs[n], false), ...(outputs[n] === root ? [] : [flag(root, false)])],
        ),
      );
    });
  };
  const tree = joinTree(motion.length);
  join(
    'C',
    tree,
    ids.ready.map((id) => ({ address: state(id, 'flag'), yes: true, no: false })),
    [...ids.cover, known],
  );
  if (ids.quiet.length)
    join(
      'Q',
      tree,
      motion.map((id) => ({ address: state(id, 'presence'), yes: false, no: true })),
      ids.quiet,
    );

  // --- Losing and finding a sensor ----------------------------------------------
  // Never require `config/reachable eq true`: after some bridge updates such a
  // rule stays false for good once a sensor has been away, while still looking
  // enabled. A real presence value that changes is proof of contact instead; the
  // bridge clears presence when a sensor is lost, and only the sensor fills it.
  // Saving the "contact" rule again makes it read the contact afresh.
  motion.forEach((id, i) => {
    const n = i + 1,
      seen = state(id, 'presence');
    const found = (value) => [
      [on, flagIs(ids.ready[i], false), condition(seen, 'eq', value), condition(seen, 'dx')],
      [flag(ids.ready[i], true), put(`/rules/${ids.lost[i]}`, { status: 'enabled' })],
    ];
    rule(
      `lost ${n} disabled`,
      [on, condition(`/sensors/${id}/config/on`, 'eq', false)],
      [flag(ids.ready[i], false)],
    );
    rule(
      lostName(n),
      [on, condition(`/sensors/${id}/config/reachable`, 'eq', false)],
      [flag(ids.ready[i], false)],
    );
    rule(`found ${n} quiet`, ...found(false));
    rule(`found ${n} active`, ...found(true));
  });

  if (limits) {
    const measured = state(ids.light, 'lightlevel'),
      report = condition(state(ids.light, 'lastupdated'), 'dx');
    rule('dark', [condition(measured, 'lt', limits.low), report], [flag(ids.dark, true)]);
    rule('bright', [condition(measured, 'gt', limits.high), report], [flag(ids.dark, false)]);
  }

  for (const r of rules)
    if (
      r.conditions.length > MAX_CONDITIONS ||
      r.actions.length > MAX_ACTIONS ||
      Buffer.byteLength(r.name) > MAX_NAME_BYTES
    )
      throw Error(`The rule "${r.name}" is larger than the bridge allows.`);
  if (new Set(rules.map((r) => r.name)).size !== rules.length)
    throw Error('Two rules have the same name.');
  return rules;
}
export const lostName = (n) => `lost ${n} contact`;

// Day and night share one level, so the shorter list repeats its last step.
export function compileTimes({ day, night }) {
  const count = Math.max(day.steps.length, night.steps.length);
  const fill = (steps) =>
    Array.from({ length: count }, (_, i) => steps[Math.min(i, steps.length - 1)]);
  return {
    day: {
      from: day.from,
      steps: fill(day.steps),
      warning: day.warning,
      undo: day.undo,
      sceneTimes: day.scenes.map((s) => s.from),
    },
    night: {
      from: night.from,
      steps: fill(night.steps),
      warning: night.warning,
      undo: night.undo,
    },
  };
}

// The virtual sensors, all starting as "nothing known, nothing running".
export function helperSensors({ group, motionCount, dark, tag }) {
  const counts = helperCounts(motionCount),
    prefix = prefixFor(group);
  const make = (key, kind, field) => ({
    key,
    body: {
      name: prefix + key,
      type: field === 'flag' ? 'CLIPGenericFlag' : 'CLIPGenericStatus',
      modelid: MODELS[kind],
      manufacturername: 'LumiHue',
      swversion: '1',
      uniqueid: `las1-${group}-${key.replace(' ', '')}-${tag}`,
      recycle: false,
      state: { [field]: field === 'flag' ? false : 0 },
      config: { on: true, reachable: true },
    },
  });
  return [
    make('phase', 'phase', 'status'),
    make('level', 'level', 'status'),
    make('profile', 'profile', 'status'),
    make('known', 'known', 'flag'),
    ...(dark ? [make('dark', 'dark', 'flag')] : []),
    ...['ready', 'cover', 'quiet'].flatMap((kind) =>
      Array.from({ length: counts[kind] }, (_, i) => make(`${kind} ${i + 1}`, kind, 'flag')),
    ),
  ];
}
export const snapshotName = (group) => `${prefixFor(group)}saved light`;

// The room can be recognised and removed from the bridge alone.
export function linkObjects({ group, room, addresses, partIds = [] }) {
  const count = Math.ceil(addresses.length / MAX_LINKS),
    prefix = prefixFor(group);
  const name = (text) => {
    let result = prefix + text;
    while (Buffer.byteLength(result) > MAX_NAME_BYTES) result = [...result].slice(0, -1).join('');
    return result.trimEnd();
  };
  return {
    parts: Array.from({ length: count }, (_, i) => ({
      name: name(`part ${i + 1}`),
      description: PART_DESCRIPTION,
      classid: 1,
      links: addresses.slice(i * MAX_LINKS, (i + 1) * MAX_LINKS),
    })),
    root: {
      name: name(room),
      description: ROOT_DESCRIPTION,
      classid: 1,
      links: [`/groups/${group}`, ...partIds.map((id) => `/resourcelinks/${id}`)],
    },
  };
}

// What a room looks like on the bridge, and what else already controls it.
import { luxFromLevel } from './settings.mjs';

const NOTHING = [{ action: 'do_nothing' }];
const tail = (address) => address?.split('/').at(-1);

export const roomsOf = (d) =>
  Object.entries(d.groups)
    .filter(([, g]) => g.type === 'Room')
    .map(([id, g]) => ({ id, name: g.name }));

function byName(items, wanted, what) {
  const name = wanted.trim().toLowerCase();
  const exact = items.filter((x) => x.name === wanted);
  const found = exact.length ? exact : items.filter((x) => x.name.trim().toLowerCase() === name);
  if (found.length === 1) return found[0];
  const known = items.map((x) => `"${x.name}"`).join(', ') || 'none';
  throw Error(
    found.length
      ? `There is more than one ${what} called "${wanted}". Rename one of them in the Hue app.`
      : `There is no ${what} called "${wanted}". Found: ${known}.`,
  );
}
export const findRoom = (d, name) => byName(roomsOf(d), name, 'room');
export const findScene = (facts, name) => byName(facts.scenes, name, `scene in ${facts.name}`);
export const findSensor = (facts, name) =>
  byName(
    facts.motion.filter((m) => m.light),
    name,
    `light sensor in ${facts.name}`,
  );

// The same automation with nothing left to do. Turning a Hue automation off is
// not enough: it has been seen to keep changing the light while "off".
export function silenced(configuration) {
  const copy = structuredClone(configuration);
  for (const slot of copy.motion.when.timeslots) {
    slot.on_motion = { recall_single: structuredClone(NOTHING) };
    slot.on_no_motion = { ...slot.on_no_motion, recall_single: structuredClone(NOTHING) };
  }
  return copy;
}
const isSilent = (configuration) =>
  configuration.motion.when.timeslots.every((slot) =>
    [slot.on_motion, slot.on_no_motion].every(
      (x) => x?.recall_single?.length === 1 && x.recall_single[0].action === 'do_nothing',
    ),
  );
function isKnownShape(configuration) {
  const slots = configuration.motion?.when?.timeslots;
  return (
    Array.isArray(slots) &&
    slots.length > 0 &&
    slots.every(
      (s) =>
        Array.isArray(s.on_motion?.recall_single) && Array.isArray(s.on_no_motion?.recall_single),
    )
  );
}

export function readRoomFacts(d, groupId) {
  const group = d.groups[groupId],
    byId = new Map(d.resources.map((r) => [r.id, r])),
    v2 = (type, address) => d.resources.find((r) => r.type === type && r.id_v1 === address),
    room = v2('room', `/groups/${groupId}`);
  const device = (service) => byId.get(service?.owner?.rid);
  const sensorIds = (group.sensors ?? []).filter((id) => d.sensors[id]);
  const levels = sensorIds
    .filter((id) => d.sensors[id].type === 'ZLLLightLevel')
    .map((id) => ({ id, device: device(v2('light_level', `/sensors/${id}`))?.id }));
  const motion = sensorIds
    .filter((id) => d.sensors[id].type === 'ZLLPresence')
    .map((id) => {
      const owner = device(v2('motion', `/sensors/${id}`));
      return {
        id,
        name: owner?.metadata?.name ?? d.sensors[id].name,
        light: levels.find((l) => l.device && l.device === owner?.id)?.id ?? null,
      };
    });

  const automations = [],
    others = [];
  for (const item of d.resources.filter((r) => r.type === 'behavior_instance')) {
    const name = item.metadata?.name || 'unnamed automation',
      { configuration } = item;
    if (!configuration?.motion) {
      // Switches are welcome; timers and "away" lighting are worth knowing about.
      if (!configuration?.buttons && room && JSON.stringify(configuration ?? {}).includes(room.id))
        others.push(name);
      continue;
    }
    const targets = (configuration.motion.where ?? []).map((w) => w.group?.rid);
    const overlaps = targets.some((rid) =>
      (byId.get(rid)?.type === 'zone' ? byId.get(rid).children : []).some((c) =>
        group.lights.includes(tail(byId.get(c.rid)?.id_v1)),
      ),
    );
    if (!targets.includes(room?.id) && !overlaps) continue;
    automations.push({
      id: item.id,
      name,
      configuration,
      problem: overlaps
        ? 'it controls a zone with lights from this room'
        : targets.length !== 1
          ? 'it controls more than this room'
          : !isKnownShape(configuration)
            ? 'its settings are of a kind this component does not know'
            : null,
      silent: isKnownShape(configuration) && isSilent(configuration),
    });
  }
  return {
    id: groupId,
    name: group.name,
    lights: group.lights,
    motion,
    otherPresence: sensorIds.filter(
      (id) => /Presence|Geofence/.test(d.sensors[id].type) && d.sensors[id].type !== 'ZLLPresence',
    ),
    presence: group.presence?.state?.presence,
    scenes: Object.entries(d.scenes)
      .filter(([, s]) => s.type === 'GroupScene' && s.group === groupId)
      .map(([id, s]) => ({ id, name: s.name })),
    automations,
    others,
  };
}

// Other bridge rules that let one of these sensors control this room.
export function competingRules(d, facts, isOwn) {
  const sensors = facts.motion.map((m) => `/sensors/${m.id}/`),
    targets = [`/groups/${facts.id}/`, '/groups/0/', ...facts.lights.map((l) => `/lights/${l}/`)];
  return Object.entries(d.rules)
    .filter(
      ([id, r]) =>
        r.status === 'enabled' &&
        !isOwn(id) &&
        r.conditions.some((c) => sensors.some((s) => c.address.startsWith(s))) &&
        r.actions.some((a) => targets.some((t) => `${a.address}/`.startsWith(t))),
    )
    .map(([, r]) => r.name);
}

// A starting point taken from how the room works today.
export function draftSettings(d, facts) {
  const names = new Map(facts.scenes.map((s) => [s.id, s.name])),
    v1 = new Map(d.resources.map((r) => [r.id, tail(r.id_v1)]));
  const pad = (n) => String(n).padStart(2, '0');
  const automation = facts.automations.find((a) => !a.problem && !a.silent);
  const slots = (automation?.configuration.motion.when.timeslots ?? [])
    .filter((s) => s.start_time?.type === 'time')
    .map((s) => ({
      from: `${pad(s.start_time.time.hour)}:${pad(s.start_time.time.minute)}`,
      scene: names.get(v1.get(s.on_motion.recall_single[0]?.action?.recall?.rid)) ?? null,
    }))
    .sort((a, b) => a.from.localeCompare(b.from));
  const isNight = (s) => s.from >= '21:00' || s.from < '04:00';
  const night = slots.filter(isNight).sort((a, b) => Number(a.from < '04:00') - Number(b.from < '04:00'))[0];
  const day = slots.filter((s) => !isNight(s));
  const light = automation?.configuration.light_level?.daylight?.daylight_sensitivity?.settings;
  const limit = light?.dark_threshold;
  return {
    component: 'adaptive-sensor',
    room: facts.name,
    day: {
      from: day[0]?.from ?? '06:30',
      minutes: [15, 30, 45, 60],
      warning: 5,
      undo: 3,
      scenes: day.length ? day : [{ from: '06:30', scene: null }],
    },
    night: {
      from: night?.from ?? '23:30',
      minutes: [3, 6, 9, 12],
      warning: 1,
      undo: 1,
      scene: night?.scene ?? null,
    },
    // The top of the Hue app's scale means "turn on no matter how light it is".
    onlyWhenDark:
      limit >= 60000 ? false : { belowLux: limit ? Math.max(1, Math.round(luxFromLevel(limit))) : 40 },
  };
}

// What a person can choose for a room, and the checks that keep it sane.
// Minutes in the file, whole seconds everywhere else.

export const DEFAULTS = Object.freeze({
  day: { from: '06:30', minutes: [15, 30, 45, 60], warning: 5, undo: 3 },
  night: { from: '23:30', minutes: [3, 6, 9, 12], warning: 1, undo: 1 },
  onlyWhenDark: { belowLux: 40 },
});

export class SettingsError extends Error {}
const fail = (message) => {
  throw new SettingsError(message);
};

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
function onlyKeys(value, allowed, where) {
  if (!isRecord(value)) fail(`${where} must be an object.`);
  for (const key of Object.keys(value))
    if (!allowed.includes(key))
      fail(`${where} has an unknown setting "${key}". Known: ${allowed.join(', ')}.`);
}
function clock(value, where) {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value))
    fail(`${where} must be a time like "06:30".`);
  return value;
}
function seconds(value, where) {
  if (typeof value !== 'number' || !Number.isFinite(value))
    fail(`${where} must be a number of minutes.`);
  const result = Math.round(value * 60);
  if (result < 10) fail(`${where} must be at least 10 seconds.`);
  if (result > 12 * 3600) fail(`${where} must be at most 12 hours.`);
  return result;
}
function sceneName(value, where) {
  if (typeof value !== 'string' || !value.trim())
    fail(`${where} must be the name of a scene in the room.`);
  return value;
}

const minutesOfDay = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
// Minutes from `start`, so a day that runs past midnight still sorts correctly.
const after = (start, t) => (minutesOfDay(t) - minutesOfDay(start) + 1440) % 1440;

function timing(input, defaults, where) {
  const minutes = input.minutes ?? defaults.minutes;
  if (!Array.isArray(minutes) || minutes.length < 1 || minutes.length > 6)
    fail(`${where}.minutes must be a list of 1 to 6 waiting times.`);
  const steps = minutes.map((m, i) => seconds(m, `${where}.minutes[${i}]`));
  const warning = seconds(input.warning ?? defaults.warning, `${where}.warning`);
  const undo = seconds(input.undo ?? defaults.undo, `${where}.undo`);
  steps.forEach((s, i) => {
    if (i && s <= steps[i - 1])
      fail(`${where}.minutes must increase: each step waits longer than the one before.`);
  });
  if (steps[0] < warning + 10)
    fail(
      `${where}.warning is part of the waiting time, so it must be shorter than the first step.`,
    );
  return { steps, warning, undo };
}

// Returns the settings with every choice filled in.
export function readSettings(input) {
  onlyKeys(
    input,
    ['component', 'room', 'day', 'night', 'onlyWhenDark', 'lightSensor'],
    'The settings file',
  );
  if (input.component !== undefined && input.component !== 'adaptive-sensor')
    fail(`This file is for "${input.component}", not for "adaptive-sensor".`);
  if (typeof input.room !== 'string' || !input.room.trim())
    fail('room must be the name of a room on your bridge.');
  const dayInput = input.day ?? {},
    nightInput = input.night ?? {};
  onlyKeys(dayInput, ['from', 'minutes', 'warning', 'undo', 'scene', 'scenes'], 'day');
  onlyKeys(nightInput, ['from', 'minutes', 'warning', 'undo', 'scene'], 'night');

  const day = {
    from: clock(dayInput.from ?? DEFAULTS.day.from, 'day.from'),
    ...timing(dayInput, DEFAULTS.day, 'day'),
  };
  const night = {
    from: clock(nightInput.from ?? DEFAULTS.night.from, 'night.from'),
    ...timing(nightInput, DEFAULTS.night, 'night'),
    scene: sceneName(nightInput.scene, 'night.scene'),
  };
  if (day.from === night.from) fail('day.from and night.from must be different times.');

  if ((dayInput.scene === undefined) === (dayInput.scenes === undefined))
    fail('day needs either one "scene" or a list of "scenes" with start times.');
  const listed =
    dayInput.scenes === undefined
      ? [{ from: day.from, scene: dayInput.scene }]
      : dayInput.scenes;
  if (!Array.isArray(listed) || listed.length < 1 || listed.length > 6)
    fail('day.scenes must be a list of 1 to 6 scenes.');
  day.scenes = listed.map((s, i) => {
    onlyKeys(s, ['from', 'scene'], `day.scenes[${i}]`);
    return {
      from: clock(s.from, `day.scenes[${i}].from`),
      scene: sceneName(s.scene, `day.scenes[${i}].scene`),
    };
  });
  if (day.scenes[0].from !== day.from)
    fail(`The first scene in day.scenes must start at ${day.from}, when the day starts.`);
  const length = after(day.from, night.from);
  day.scenes.forEach((s, i) => {
    const at = after(day.from, s.from);
    if (at >= length) fail(`day.scenes[${i}] starts after the night has begun.`);
    if (i && at <= after(day.from, day.scenes[i - 1].from))
      fail('day.scenes must be in order, with different start times.');
  });

  const dark = input.onlyWhenDark ?? DEFAULTS.onlyWhenDark;
  let onlyWhenDark = null;
  if (dark !== false) {
    onlyKeys(dark, ['belowLux'], 'onlyWhenDark');
    const lux = dark.belowLux ?? DEFAULTS.onlyWhenDark.belowLux;
    if (typeof lux !== 'number' || !(lux >= 1 && lux <= 10000))
      fail('onlyWhenDark.belowLux must be between 1 and 10000, or use onlyWhenDark: false.');
    onlyWhenDark = { belowLux: lux };
  }
  if (input.lightSensor !== undefined && typeof input.lightSensor !== 'string')
    fail('lightSensor must be the name of a sensor in the room.');
  return {
    room: input.room,
    day,
    night,
    onlyWhenDark,
    ...(input.lightSensor === undefined ? {} : { lightSensor: input.lightSensor }),
  };
}

// The bridge stores light as 10000 * log10(lux) + 1. It turns "bright" only well
// above the dark limit, so a lamp or a passing cloud cannot make it flicker.
export const LIGHT_MARGIN = 7000;
export function lightLimits(belowLux) {
  const low = Math.round(10000 * Math.log10(belowLux) + 1);
  return { low, high: low + LIGHT_MARGIN };
}
export const luxFromLevel = (level) => 10 ** ((level - 1) / 10000);

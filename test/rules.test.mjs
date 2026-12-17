import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { compileRules, compileTimes, duration, during, helperCounts, joinTree, linkObjects } from '../components/adaptive-sensor/rules.mjs';
import { DEFAULTS, SettingsError, lightLimits, luxFromLevel, readSettings } from '../components/adaptive-sensor/settings.mjs';
import { planRoom } from '../components/adaptive-sensor/plan.mjs';

const numbered = (letter, n) => Array.from({ length: n }, (_, i) => `${letter}${i + 1}`);
const idsFor = (n, scenes = 3) => {
  const counts = helperCounts(n);
  return {
    group: '7', motion: numbered('M', n), phase: 'PHASE', level: 'LEVEL', profile: 'PROFILE', known: 'KNOWN', snapshot: 'SAVED',
    ready: numbered('R', n), cover: numbered('C', counts.cover), quiet: numbered('Q', counts.quiet), lost: numbered('X', n),
    dayScenes: numbered('s', scenes), nightScene: 'sn',
  };
};
const minimal = (extra = {}) => ({ room: 'Living room', day: { scene: 'Day' }, night: { scene: 'Night' }, ...extra });
const standard = readSettings(
  minimal({
    day: { scenes: [{ from: '06:30', scene: 'Morning' }, { from: '08:00', scene: 'Day' }, { from: '16:00', scene: 'Evening' }] },
  }),
);

// The reference was taken from the version that has been running in a home.
// Two rules differ on purpose: there, a sensor that was lost during the warning
// turned the light off when it came back. See "a sensor lost during the warning".
test('the standard times give exactly the rules that were proven in a home', () => {
  const reference = JSON.parse(fs.readFileSync(new URL('./reference-rules.json', import.meta.url)));
  const replaced = { 'LA7 known early': 'LA7 unknown early', 'LA7 known dimmed': 'LA7 unknown dimmed' };
  for (const n of [1, 5]) {
    const rules = compileRules(idsFor(n), compileTimes(standard));
    const found = Object.fromEntries(rules.map(({ name, conditions, actions }) => [name, { name, conditions, actions }]));
    for (const [before, now] of Object.entries(replaced)) {
      assert.ok(reference[n][before] && found[now]);
      delete reference[n][before];
      delete found[now];
    }
    assert.deepEqual(found, reference[n]);
  }
});

test('no rule waits for a sensor to be reachable; that freezes after a dropout', () => {
  for (const n of [1, 2, 3, 9])
    for (const r of compileRules(idsFor(n), compileTimes(standard)))
      for (const c of r.conditions)
        assert.ok(!(c.address.endsWith('/config/reachable') && c.value !== 'false'), r.name);
});

test('every rule fits the limits of the bridge, up to many sensors and steps', () => {
  const longest = readSettings(minimal({ day: { scene: 'Day', minutes: [5, 10, 20, 30, 60, 90], warning: 2 } }));
  for (const n of [1, 2, 3, 4, 5, 16, 17, 40]) {
    const rules = compileRules(idsFor(n, 1), compileTimes(longest));
    for (const r of rules) {
      assert.ok(r.conditions.length <= 8 && r.actions.length <= 8, r.name);
      assert.ok(Buffer.byteLength(r.name) <= 32, r.name);
      assert.equal(r.status, 'disabled');
    }
    assert.equal(new Set(rules.map((r) => r.name)).size, rules.length);
  }
});

test('a light limit adds one condition and two rules', () => {
  const ids = { ...idsFor(1), dark: 'DARK', light: 'LUX' };
  const plain = compileRules(idsFor(1), compileTimes(standard)),
    limited = compileRules(ids, compileTimes(standard), lightLimits(40));
  assert.equal(limited.length, plain.length + 2);
  assert.throws(() => compileRules(idsFor(1), compileTimes(standard), lightLimits(40)));
  assert.throws(() => compileRules(ids, compileTimes(standard)));
});

test('a different number of day and night steps is filled up with the longest', () => {
  const times = compileTimes(readSettings(minimal({ day: { scene: 'Day', minutes: [20] }, night: { scene: 'Night', minutes: [3, 6] } })));
  assert.deepEqual(times.day.steps, [1200, 1200]);
  assert.deepEqual(times.night.steps, [180, 360]);
});

test('times and trees', () => {
  assert.equal(duration(3599), 'PT00:59:59');
  assert.equal(during('06:30', '23:30').operator, 'in');
  assert.deepEqual(during('23:30', '06:30'), { address: '/config/localtime', operator: 'not in', value: 'T06:30:00/T23:30:00' });
  assert.equal(joinTree(4).length, 1);
  assert.equal(joinTree(5).length, 3);
  assert.throws(() => joinTree(0));
  for (const lux of [1, 40, 318, 10000]) assert.ok(Math.abs(luxFromLevel(lightLimits(lux).low) / lux - 1) < 0.001);
});

test('lists stay within 64 links and names within 32 bytes, also in Danish', () => {
  const { parts, root } = linkObjects({ group: '81', room: 'Køkken-alrum med højt til loftet', addresses: numbered('/rules/', 130), partIds: ['1', '2', '3'] });
  assert.deepEqual(parts.map((p) => p.links.length), [64, 64, 2]);
  assert.ok(Buffer.byteLength(root.name) <= 32);
  assert.ok(!root.name.includes('�'));
});

test('a short settings file is filled in with the standard times', () => {
  const s = readSettings(minimal());
  assert.deepEqual(s.day.steps, DEFAULTS.day.minutes.map((m) => m * 60));
  assert.deepEqual(s.day.scenes, [{ from: '06:30', scene: 'Day' }]);
  assert.deepEqual(s.onlyWhenDark, { belowLux: 40 });
  assert.equal(readSettings(minimal({ onlyWhenDark: false })).onlyWhenDark, null);
});

test('mistakes in the settings file are explained', () => {
  const wrong = [
    [{ room: undefined }, /room must be/],
    [{ rum: 'Stue' }, /unknown setting "rum"/],
    [{ component: 'panel' }, /"panel"/],
    [{ day: { scene: 'Day', from: '6:30' } }, /time like/],
    [{ day: {} }, /either one "scene"/],
    [{ day: { scene: 'Day', scenes: [] } }, /either one "scene"/],
    [{ day: { scene: 'Day', minutes: [15, 10] } }, /must increase/],
    [{ day: { scene: 'Day', minutes: [5], warning: 5 } }, /shorter than the first/],
    [{ day: { scene: 'Day', minutes: [] } }, /1 to 6/],
    [{ day: { scene: 'Day', minutes: ['15'] } }, /number of minutes/],
    [{ day: { scenes: [{ from: '07:00', scene: 'Day' }] } }, /must start at 06:30/],
    [{ day: { scenes: [{ from: '06:30', scene: 'A' }, { from: '23:45', scene: 'B' }] } }, /after the night/],
    [{ day: { scenes: [{ from: '06:30', scene: 'A' }, { from: '16:00', scene: 'B' }, { from: '08:00', scene: 'C' }] } }, /in order/],
    [{ night: { scene: 'Night', from: '06:30' } }, /different times/],
    [{ night: { scene: null } }, /night.scene/],
    [{ onlyWhenDark: { belowLux: 0 } }, /between 1 and 10000/],
  ];
  for (const [extra, message] of wrong)
    assert.throws(() => readSettings(minimal(extra)), (e) => e instanceof SettingsError && message.test(e.message), JSON.stringify(extra));
  assert.throws(() => planRoom({}, null), SettingsError);
});

test('a day that runs past midnight is allowed', () => {
  const s = readSettings(minimal({ day: { from: '10:00', scenes: [{ from: '10:00', scene: 'A' }, { from: '00:30', scene: 'B' }] }, night: { from: '02:00', scene: 'Night' } }));
  const rules = compileRules(idsFor(1, 2), compileTimes(s));
  assert.equal(rules.find((r) => r.name.endsWith('day on 2')).conditions.find((c) => c.address === '/config/localtime').operator, 'in');
  assert.equal(rules.find((r) => r.name.endsWith('day on 1')).conditions.find((c) => c.address === '/config/localtime').operator, 'not in');
});

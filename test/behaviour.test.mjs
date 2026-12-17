// The installed rules, run by the simulated bridge. No real lights.
import assert from 'node:assert/strict';
import { test as single } from 'node:test';
import { roomStatus } from '../components/adaptive-sensor/install.mjs';
import { capture } from '../lib/snapshot.mjs';
import { installed as install, settings } from './helpers.mjs';

// Everything is tried with the rules running in either order.
let reverse = false;
const installed = (t, options) => install(t, { reverse, ...options });
const test = (name, run) =>
  single(name, async (t) => {
    for (const order of [false, true])
      await t.test(order ? 'rules in reverse order' : 'rules in order', async (u) => {
        reverse = order;
        await run(u);
      });
  });

const MIN = 60;
const MORNING = [120, 120], DAY = [200, 200], EVENING = [90, 90], NIGHT = [10, 10];
const status = async (h) => roomStatus(await capture(h.bridge), h.group);
async function waiting(h) {
  return (await status(h)).waitingMinutes;
}

test('someone enters: the right scene, then 15 minutes with a dimmed warning, then off', async (t) => {
  const h = await installed(t);
  h.sim.pass(h.sensors[0]);
  assert.deepEqual(h.sim.levels(h.group), DAY);
  h.sim.wait(10 * MIN - 5);
  assert.deepEqual(h.sim.levels(h.group), DAY);
  h.sim.wait(10);
  assert.deepEqual(h.sim.levels(h.group), [162, 162], 'dimmed, not off');
  h.sim.wait(5 * MIN - 10);
  assert.ok(h.sim.isOn(h.group));
  h.sim.wait(15);
  assert.ok(!h.sim.isOn(h.group));
});

test('moving during the warning brings the light back and earns a longer wait, up to 60', async (t) => {
  const h = await installed(t);
  h.sim.pass(h.sensors[0]);
  for (const next of [30, 45, 60, 60]) {
    h.sim.wait(((await waiting(h)) - 4) * MIN);
    assert.deepEqual(h.sim.levels(h.group), [162, 162]);
    h.sim.pass(h.sensors[0]);
    assert.deepEqual(h.sim.levels(h.group), DAY);
    assert.equal(await waiting(h), next);
  }
});

test('activity before the warning starts the same wait again, without a longer one', async (t) => {
  const h = await installed(t);
  h.sim.pass(h.sensors[0]);
  for (let i = 0; i < 6; i++) {
    h.sim.wait(8 * MIN);
    h.sim.pass(h.sensors[0]);
  }
  assert.deepEqual(h.sim.levels(h.group), DAY);
  assert.equal(await waiting(h), 15);
});

test('after it went out, activity within 3 minutes undoes it; later is a new visit', async (t) => {
  const h = await installed(t);
  h.sim.pass(h.sensors[0]);
  h.sim.wait(15 * MIN + 30);
  assert.ok(!h.sim.isOn(h.group));
  h.sim.pass(h.sensors[0]);
  assert.deepEqual(h.sim.levels(h.group), DAY);
  assert.equal(await waiting(h), 30);

  h.sim.wait(30 * MIN + 30);
  assert.ok(!h.sim.isOn(h.group));
  h.sim.wait(4 * MIN);
  h.sim.pass(h.sensors[0]);
  assert.ok(h.sim.isOn(h.group));
  assert.equal(await waiting(h), 15);
});

test('turning the light on by hand after it went out also counts as "I am still here"', async (t) => {
  const h = await installed(t);
  h.sim.pass(h.sensors[0]);
  h.sim.wait(15 * MIN + 60);
  h.sim.byHand(h.group, { on: true });
  h.sim.wait(2);
  assert.equal(await waiting(h), 30);
});

test('each lamp gets its own light back, also one that was off', async (t) => {
  const h = await installed(t);
  h.sim.pass(h.sensors[0]);
  h.sim.d.lights[h.sim.d.groups[h.group].lights[1]].state.on = false;
  h.sim.wait(11 * MIN);
  assert.deepEqual(h.sim.levels(h.group), [162, 0]);
  h.sim.pass(h.sensors[0]);
  assert.deepEqual(h.sim.levels(h.group), [200, 0]);
});

test('turning it off by hand wins: it stays off until new activity, and starts over', async (t) => {
  const h = await installed(t);
  h.sim.pass(h.sensors[0]);
  h.sim.wait(11 * MIN);
  h.sim.pass(h.sensors[0]);
  assert.equal(await waiting(h), 30);
  h.sim.motion(h.sensors[0], true);
  h.sim.byHand(h.group, { on: false });
  h.sim.wait(30);
  assert.ok(!h.sim.isOn(h.group), 'still moving does not turn it on again');
  h.sim.motion(h.sensors[0], false);
  h.sim.wait(5);
  h.sim.pass(h.sensors[0]);
  assert.ok(!h.sim.isOn(h.group) || (await waiting(h)) === 15);
  h.sim.wait(5);
  h.sim.pass(h.sensors[0]);
  assert.ok(h.sim.isOn(h.group));
  assert.equal(await waiting(h), 15);
});

test('turning off the whole home counts as turned off by hand', async (t) => {
  const h = await installed(t);
  h.sim.pass(h.sensors[0]);
  h.sim.byHand('0', { on: false });
  assert.equal((await status(h)).phase, 'turned off by someone; waiting for new activity');
});

test('light turned on by hand is also turned off again when the room is empty', async (t) => {
  const h = await installed(t);
  h.sim.byHand(h.group, { on: true, bri: 77 });
  h.sim.wait(5);
  assert.deepEqual(h.sim.levels(h.group), [77, 77], 'the chosen light is left alone');
  h.sim.wait(15 * MIN + 5);
  assert.ok(!h.sim.isOn(h.group));
});

test('each part of the day has its scene', async (t) => {
  for (const [start, light] of [['07:00', MORNING], ['12:00', DAY], ['20:00', EVENING], ['23:45', NIGHT], ['03:00', NIGHT]]) {
    const h = await installed(t, { start: `2026-11-02T${start}:00` });
    h.sim.pass(h.sensors[0]);
    assert.deepEqual(h.sim.levels(h.group), light, start);
  }
});

test('at night the waits are 3, 6, 9 and 12 minutes', async (t) => {
  const h = await installed(t, { start: '2026-11-02T01:00:00' });
  h.sim.pass(h.sensors[0]);
  for (const next of [6, 9, 12, 12]) {
    h.sim.wait((await waiting(h)) * MIN - 40);
    h.sim.pass(h.sensors[0]);
    assert.equal(await waiting(h), next);
  }
  h.sim.wait(12 * MIN + 5);
  assert.ok(!h.sim.isOn(h.group));
});

test('a visit keeps its pace when the clock passes into the night', async (t) => {
  const h = await installed(t, { start: '2026-11-02T23:20:00' });
  h.sim.pass(h.sensors[0]);
  h.sim.wait(13 * MIN);
  assert.ok(h.sim.isOn(h.group), 'still the evening countdown');
  h.sim.pass(h.sensors[0]);
  assert.equal((await status(h)).profile, 'day');
  h.sim.wait(30 * MIN + 4 * MIN);
  h.sim.pass(h.sensors[0]);
  assert.deepEqual(h.sim.levels(h.group), NIGHT);
  assert.equal(await waiting(h), 3);
});

test('with several sensors, one person anywhere keeps the light on', async (t) => {
  for (const sensors of [2, 3, 6]) {
    const h = await installed(t, { sensors });
    h.sim.pass(h.sensors[0]);
    for (let i = 0; i < sensors * 2; i++) {
      h.sim.wait(7 * MIN);
      h.sim.pass(h.sensors[i % sensors]);
    }
    assert.deepEqual(h.sim.levels(h.group), DAY);
    h.sim.motion(h.sensors.at(-1), true);
    h.sim.wait(90 * MIN);
    assert.deepEqual(h.sim.levels(h.group), DAY, 'someone is still there');
    h.sim.motion(h.sensors.at(-1), false);
    h.sim.wait(15 * MIN + 5);
    assert.ok(!h.sim.isOn(h.group));
  }
});

test('a lost sensor stops everything from turning off, and it recovers again and again', async (t) => {
  for (const forgetsContact of [true, false])
    for (const sensors of [1, 2, 3]) {
      const h = await installed(t, { sensors, forgetsContact });
      for (let round = 0; round < 3; round++) {
        h.sim.pass(h.sensors[0]);
        assert.ok(h.sim.isOn(h.group));
        h.sim.wait(2 * MIN);
        h.sim.lose(h.sensors[0]);
        h.sim.wait(60 * MIN);
        assert.ok(h.sim.isOn(h.group), 'never off on old information');
        assert.match((await status(h)).problems.join(), /has not reported/);
        h.sim.find(h.sensors[0]);
        assert.deepEqual((await status(h)).problems, []);
        h.sim.wait(10 * MIN);
        assert.ok(h.sim.isOn(h.group), 'a full wait after it came back');
        h.sim.wait(5 * MIN + 10);
        assert.ok(!h.sim.isOn(h.group));
        h.sim.wait(5 * MIN);
      }
    }
});

test('a sensor lost during the warning gives the light back when it returns', async (t) => {
  const h = await installed(t);
  h.sim.pass(h.sensors[0]);
  h.sim.wait(11 * MIN);
  h.sim.lose(h.sensors[0]);
  h.sim.wait(20 * MIN);
  assert.ok(h.sim.isOn(h.group));
  h.sim.find(h.sensors[0]);
  h.sim.wait(3);
  assert.deepEqual(h.sim.levels(h.group), DAY);
  h.sim.wait(9 * MIN);
  assert.deepEqual(h.sim.levels(h.group), DAY, 'and a full wait');
});

test('a sensor turned off in the app is handled like a lost one', async (t) => {
  const h = await installed(t);
  h.sim.pass(h.sensors[0]);
  h.sim.configure(h.sensors[0], { on: false });
  h.sim.wait(30 * MIN);
  assert.ok(h.sim.isOn(h.group));
  h.sim.configure(h.sensors[0], { on: true });
  h.sim.pass(h.sensors[0]);
  h.sim.wait(15 * MIN + 5);
  assert.ok(!h.sim.isOn(h.group));
});

test('only when dark: daylight keeps it off, and its own light does not turn it off', async (t) => {
  const h = await installed(t, { input: settings({ onlyWhenDark: { belowLux: 40 } }) });
  h.sim.lightLevel(h.group, 25000);
  h.sim.pass(h.sensors[0]);
  assert.ok(!h.sim.isOn(h.group));
  h.sim.lightLevel(h.group, 18000);
  h.sim.wait(MIN);
  h.sim.pass(h.sensors[0]);
  assert.ok(!h.sim.isOn(h.group), 'not dark enough yet');
  h.sim.lightLevel(h.group, 15000);
  h.sim.wait(MIN);
  h.sim.pass(h.sensors[0]);
  assert.ok(h.sim.isOn(h.group));
  h.sim.lightLevel(h.group, 30000);
  h.sim.wait(2 * MIN);
  h.sim.pass(h.sensors[0]);
  assert.ok(h.sim.isOn(h.group));
});

test('own times: one fixed wait, or six steps', async (t) => {
  const one = await installed(t, { input: settings({ day: { scene: 'Day', minutes: [20], warning: 2, undo: 1 } }) });
  one.sim.pass(one.sensors[0]);
  one.sim.wait(19 * MIN);
  one.sim.pass(one.sensors[0]);
  assert.equal(await waiting(one), 20);
  one.sim.wait(20 * MIN + 5);
  assert.ok(!one.sim.isOn(one.group));

  const six = await installed(t, { input: settings({ day: { scene: 'Day', minutes: [5, 10, 20, 30, 60, 90], warning: 1 } }) });
  six.sim.pass(six.sensors[0]);
  for (const next of [10, 20, 30, 60, 90, 90]) {
    six.sim.wait((await waiting(six)) * MIN - 30);
    six.sim.pass(six.sensors[0]);
    assert.equal(await waiting(six), next);
  }
});

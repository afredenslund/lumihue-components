import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { allStatus, installRoom, removeRoom } from '../components/adaptive-sensor/install.mjs';
import { describePlan, planRoom } from '../components/adaptive-sensor/plan.mjs';
import { ownObjects, readRoom } from '../components/adaptive-sensor/read.mjs';
import { draftSettings, readRoomFacts } from '../components/adaptive-sensor/room.mjs';
import { capture, differences } from '../lib/snapshot.mjs';
import { home, installed, noPause, settings, tempStore } from './helpers.mjs';
import { KEY } from './simulated-bridge.mjs';

const plan = async (h, input = settings()) => planRoom(await capture(h.bridge), input);
const everyFile = (folder) =>
  fs.readdirSync(folder, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));

test('a plan changes nothing and says what will happen', async () => {
  const h = home();
  h.sim.addAutomation(h.group, { name: 'Living room motion' });
  const p = await plan(h);
  assert.deepEqual(p.problems, []);
  assert.deepEqual(h.sim.log, []);
  const text = describePlan(p);
  assert.match(text, /Adds 42 rules \(room for 250\)/);
  assert.match(text, /"Living room motion" from the Hue app stops changing the light/);
  assert.match(text, /15 → 30 → 45 → 60 min/);
  assert.match(text, /Nothing has been changed yet/);
});

test('what the plan counts is what the installation adds', async (t) => {
  for (const sensors of [1, 2, 3, 6]) {
    const h = home({ sensors }),
      p = await plan(h, settings({ onlyWhenDark: { belowLux: 40 } })),
      before = h.sim.capabilities;
    await installRoom({ bridge: h.bridge, store: tempStore(t), input: settings({ onlyWhenDark: { belowLux: 40 } }), pause: noPause });
    const after = h.sim.capabilities;
    assert.deepEqual(p.needs, {
      rules: before.rules.available - after.rules.available,
      conditions: before.rules.conditions.available - after.rules.conditions.available,
      actions: before.rules.actions.available - after.rules.actions.available,
      sensors: before.sensors.available - after.sensors.available,
      scenes: 1,
      resourcelinks: before.resourcelinks.available - after.resourcelinks.available,
    });
  }
});

test('installing never touches a lamp, another room or a sensor setting', async (t) => {
  const h = home(),
    id = h.sim.addAutomation(h.group),
    before = await capture(h.bridge);
  await installRoom({ bridge: h.bridge, store: tempStore(t), input: settings(), pause: noPause });
  for (const { path } of h.sim.log) assert.ok(!/^(lights|groups)\//.test(path), path);
  const after = await capture(h.bridge),
    own = ownObjects(after, h.group);
  assert.deepEqual(differences(before, after, { ignore: { ...own, automations: [id] } }), []);
  assert.deepEqual(after.lights, before.lights);
});

test('Hue\'s own automation is made silent before the new rules are switched on', async (t) => {
  const { sim, automationId } = await installed(t);
  const silenced = sim.log.findIndex((c) => c.path.includes('behavior_instance')),
    enabled = sim.log.findIndex((c) => c.method === 'PUT' && c.path.startsWith('rules/'));
  assert.ok(silenced > 0 && silenced < enabled);
  for (const slot of sim.automation(automationId).configuration.motion.when.timeslots) {
    assert.deepEqual(slot.on_motion.recall_single, [{ action: 'do_nothing' }]);
    assert.deepEqual(slot.on_no_motion.recall_single, [{ action: 'do_nothing' }]);
    assert.equal(slot.on_no_motion.after.minutes, 10);
  }
});

test('removing it leaves the bridge exactly as it was', async (t) => {
  const h = home({ sensors: 3 }),
    store = tempStore(t);
  h.sim.addAutomation(h.group);
  const before = await capture(h.bridge);
  await installRoom({ bridge: h.bridge, store, input: settings(), pause: noPause });
  h.sim.pass(h.sensors[0]);
  const { notes } = await removeRoom({ bridge: h.bridge, store, room: 'living room' });
  assert.deepEqual(notes, []);
  const after = await capture(h.bridge);
  assert.deepEqual(differences(before, after), []);
  assert.equal(store.room(h.bridge.id, h.group), null);
});

test('a failure at any point puts everything back', async (t) => {
  for (const [method, path, nth] of [
    ['POST', /^sensors$/, 3],
    ['POST', /^scenes$/, 1],
    ['POST', /^rules$/, 1],
    ['POST', /^rules$/, 30],
    ['POST', /^resourcelinks$/, 2],
    ['PUT', /behavior_instance/, 1],
    ['PUT', /^rules\//, 1],
    ['PUT', /^rules\//, 25],
    ['PUT', /^sensors\//, 1],
  ]) {
    const h = home(),
      store = tempStore(t);
    h.sim.addAutomation(h.group);
    const before = await capture(h.bridge);
    h.sim.failOn(method, path, nth);
    await assert.rejects(installRoom({ bridge: h.bridge, store, input: settings(), pause: noPause }), /back to how it was/, `${method} ${path} ${nth}`);
    assert.deepEqual(differences(before, await capture(h.bridge)), [], `${method} ${path} ${nth}`);
    assert.equal(store.room(h.bridge.id, h.group), null);
  }
});

test('if the clean-up fails too, remove finishes the job later', async (t) => {
  const h = home(),
    store = tempStore(t);
  h.sim.addAutomation(h.group);
  const before = await capture(h.bridge);
  h.sim.failOn('PUT', /^rules\//, 10);
  h.sim.failOn('DELETE', /^rules\//, 5);
  await assert.rejects(installRoom({ bridge: h.bridge, store, input: settings(), pause: noPause }), /lumihue remove "Living room" --yes/);
  const [s] = allStatus(await capture(h.bridge));
  assert.equal(s.working, false);
  await removeRoom({ bridge: h.bridge, store, room: 'Living room' });
  assert.deepEqual(differences(before, await capture(h.bridge)), []);
});

test('installing again changes the times and still knows the original automation', async (t) => {
  const h = await installed(t),
    rules = Object.keys(h.sim.d.rules).length;
  await installRoom({ bridge: h.bridge, store: h.store, input: settings({ day: { scene: 'Day', minutes: [10, 20, 40, 80] } }), pause: noPause });
  assert.equal(Object.keys(h.sim.d.rules).length, rules - 2, 'one day scene instead of three');
  const room = readRoom(await capture(h.bridge), h.group);
  assert.deepEqual(room.choices.day.steps, [600, 1200, 2400, 4800]);
  await removeRoom({ bridge: h.bridge, store: h.store, room: 'Living room' });
  assert.deepEqual(h.sim.automation(h.automationId).configuration, h.original);
});

test('the choices can be read back from the bridge alone', async (t) => {
  const input = settings({
    day: { from: '07:15', minutes: [8, 16], warning: 1.5, undo: 2, scenes: [{ from: '07:15', scene: 'Morning' }, { from: '12:00', scene: 'Day' }] },
    night: { from: '00:30', minutes: [2, 4, 6], warning: 0.5, undo: 0.5, scene: 'Night' },
    onlyWhenDark: { belowLux: 25 },
  });
  const h = await installed(t, { input, sensors: 5 });
  const { choices } = readRoom(await capture(h.bridge), h.group);
  assert.deepEqual(choices, {
    day: { from: '07:15', steps: [480, 960], warning: 90, undo: 120, scenes: input.day.scenes },
    night: { from: '00:30', steps: [120, 240, 360], warning: 30, undo: 30, scene: 'Night' },
    onlyWhenDark: { belowLux: 25 },
  });
});

test('two rooms live side by side', async (t) => {
  const h = await installed(t);
  await installRoom({ bridge: h.bridge, store: h.store, input: settings({ room: 'Hall' }), pause: noPause });
  assert.deepEqual(allStatus(await capture(h.bridge)).map((s) => [s.name, s.working]).sort(), [['Hall', true], ['Living room', true]]);
  h.sim.pass(h.sensors[0]);
  h.sim.wait(16 * 60);
  assert.ok(!h.sim.isOn(h.group));
  await removeRoom({ bridge: h.bridge, store: h.store, room: 'Hall' });
  assert.deepEqual(allStatus(await capture(h.bridge)).map((s) => s.working), [true]);
});

test('status notices changed, missing and switched off rules', async (t) => {
  const broken = async (change, message) => {
    const h = await installed(t);
    change(h.sim, (name) => Object.keys(h.sim.d.rules).find((id) => h.sim.d.rules[id].name.endsWith(name)), h);
    const [s] = allStatus(await capture(h.bridge));
    assert.equal(s.working, false);
    assert.match(s.problems.join('\n'), message);
  };
  await broken((sim, rule) => delete sim.d.rules[rule('D off')], /"D off" is missing/);
  await broken((sim, rule) => (sim.d.rules[rule('D warn')].actions[0].body.bri_inc = -10), /"LA2 D warn" was changed/);
  await broken((sim, rule) => (sim.d.rules[rule('activity')].status = 'disabled'), /switched off/);
  await broken((sim) => delete sim.d.scenes['Liv-Night'], /has been deleted/);
  await broken((sim, _, h) => sim.addSensor(h.group, 'New sensor'), /sensors in the room have changed/);
  await broken((sim, _, h) => sim.addAutomation(h.group, { name: 'New one' }), /"New one" controls the room at the same time/);
});

test('it refuses when something would fight over the light or does not fit', async () => {
  const refused = async (setup, message, input) => {
    const h = home(setup.home);
    setup.change?.(h.sim, h.group, h);
    const p = await plan(h, input);
    assert.match(p.problems.join('\n'), message);
    await assert.rejects(installRoom({ bridge: h.bridge, store: { room() {}, saveBackup() {} }, input: input ?? settings(), pause: noPause }), message);
    assert.deepEqual(h.sim.log, []);
  };
  await refused({ home: { sensors: 0 } }, /no Hue motion sensor/);
  await refused({ change: (sim, g) => sim.addAutomation(g, { zone: true }) }, /controls a zone/);
  await refused(
    { change: (sim, g, h) => (sim.d.rules[1] = { name: 'Old rule', status: 'enabled', conditions: [{ address: `/sensors/${h.sensors[0]}/state/presence`, operator: 'eq', value: 'true' }], actions: [{ address: `/groups/${g}/action`, method: 'PUT', body: { on: true } }] }) },
    /"Old rule" already controls/,
  );
  await refused(
    { change: (sim, g) => (sim.d.resourcelinks[1] = { name: 'Living room', description: 'LumiHue adaptive room v5', links: [`/groups/${g}`] }) },
    /already controlled by LumiHue/,
  );
  await refused(
    { change: (sim) => { for (let i = 1; i <= 220; i++) sim.d.rules[i] = { name: `r${i}`, status: 'enabled', conditions: [], actions: [] }; } },
    /room for 30 more rules, but 42 are needed/,
  );
});

test('unknown rooms and scenes are answered with the names that exist', async () => {
  const h = home();
  await assert.rejects(plan(h, settings({ room: 'Stue' })), /no room called "Stue". Found: "Hall", "Living room"/);
  await assert.rejects(plan(h, settings({ night: { scene: 'Dark' } })), /no scene in Living room called "Dark". Found: "Morning"/);
});

test('a sensor without contact is accepted, but nothing turns off before it reports', async (t) => {
  const h = home();
  h.sim.lose(h.sensors[0]);
  const p = await plan(h);
  assert.deepEqual(p.problems, []);
  assert.match(p.warnings.join(), /has no contact/);
  await installRoom({ bridge: h.bridge, store: tempStore(t), input: settings(), pause: noPause });
  h.sim.byHand(h.group, { on: true });
  h.sim.wait(3600);
  assert.ok(h.sim.isOn(h.group));
  h.sim.find(h.sensors[0]);
  h.sim.wait(15 * 60 + 10);
  assert.ok(!h.sim.isOn(h.group));
});

test('light that is already on when it is installed is counted from now', async (t) => {
  const h = home();
  h.sim.byHand(h.group, { on: true, bri: 150 });
  await installRoom({ bridge: h.bridge, store: tempStore(t), input: settings(), pause: noPause });
  h.sim.wait(9 * 60);
  assert.deepEqual(h.sim.levels(h.group), [150, 150]);
  h.sim.wait(6 * 60 + 10);
  assert.ok(!h.sim.isOn(h.group));
});

test('it is not taken away in the middle of a warning', async (t) => {
  const h = await installed(t);
  h.sim.pass(h.sensors[0]);
  h.sim.wait(11 * 60);
  await assert.rejects(removeRoom({ bridge: h.bridge, store: h.store, room: 'Living room' }), /dimmed as a warning/);
  h.sim.pass(h.sensors[0]);
  h.sim.wait(5);
  await removeRoom({ bridge: h.bridge, store: h.store, room: 'Living room' });
});

test('a room with a dead sensor can always be removed, also while dimmed', async (t) => {
  const h = await installed(t);
  h.sim.pass(h.sensors[0]);
  h.sim.wait(11 * 60);
  h.sim.lose(h.sensors[0]);
  h.sim.wait(3600);
  await removeRoom({ bridge: h.bridge, store: h.store, room: 'Living room' });
  assert.deepEqual(h.sim.automation(h.automationId).configuration, h.original);
});

test('an automation changed in the Hue app since is left alone, and said so', async (t) => {
  const h = await installed(t);
  h.sim.automation(h.automationId).configuration.motion.when.timeslots.pop();
  const { notes } = await removeRoom({ bridge: h.bridge, store: h.store, room: 'Living room' });
  assert.match(notes.join(), /was changed in the Hue app/);
  assert.equal(h.sim.automation(h.automationId).configuration.motion.when.timeslots.length, 3);
});

test('it can be removed from another computer, which says what it cannot restore', async (t) => {
  const h = await installed(t);
  const { notes } = await removeRoom({ bridge: h.bridge, store: tempStore(t), room: 'Living room' });
  assert.match(notes.join(), /original settings are not on this computer/);
  assert.deepEqual(allStatus(await capture(h.bridge)), []);
});

test('the key to the bridge is never written to a backup', async (t) => {
  const h = await installed(t);
  await removeRoom({ bridge: h.bridge, store: h.store, room: 'Living room' });
  const files = everyFile(h.store.root);
  assert.ok(files.length >= 2);
  for (const file of files) {
    assert.ok(!fs.readFileSync(file, 'utf8').includes(KEY), file);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
});

test('a draft follows the automation that is in the room today', async () => {
  const h = home();
  h.sim.addAutomation(h.group);
  const d = await capture(h.bridge),
    draft = draftSettings(d, readRoomFacts(d, h.group));
  assert.deepEqual(draft.day.scenes, [{ from: '06:30', scene: 'Morning' }, { from: '08:00', scene: 'Day' }, { from: '16:00', scene: 'Evening' }]);
  assert.equal(draft.night.from, '23:00');
  assert.equal(draft.night.scene, 'Night');
  assert.equal(draft.onlyWhenDark, false);
  assert.deepEqual(planRoom(d, draft).problems, []);
  // Without an automation the scenes are left for the person to choose.
  const bare = home(),
    e = await capture(bare.bridge);
  assert.throws(() => planRoom(e, draftSettings(e, readRoomFacts(e, bare.group))), /must be the name of a scene/);
});

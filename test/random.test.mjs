// Random evenings: people come and go, use switches, and sensors drop out.
// Whatever happens, a few promises must hold.
import assert from 'node:assert/strict';
import test from 'node:test';
import { installed, settings } from './helpers.mjs';

function random(seed) {
  let x = seed * 2654435761 + 1;
  return (n) => {
    x = (Math.imul(x ^ (x >>> 15), 1 | x) + 0x6d2b79f5) | 0;
    return ((x ^ (x >>> 14)) >>> 0) % n;
  };
}
const ROUNDS = Number(process.env.ROUNDS ?? 12);

test('the promises hold through random evenings', async (t) => {
  for (let seed = 1; seed <= ROUNDS; seed++) {
    const pick = random(seed),
      sensors = 1 + pick(4);
    const h = await installed(t, {
      sensors,
      reverse: seed % 2 === 0,
      forgetsContact: seed % 3 !== 0,
      start: `2026-11-02T${String(pick(24)).padStart(2, '0')}:${String(pick(60)).padStart(2, '0')}:00`,
      input: settings({
        day: { scene: 'Day', minutes: [4, 8, 12], warning: 1, undo: 1 },
        night: { scene: 'Night', minutes: [2, 3], warning: 0.5, undo: 0.5 },
      }),
    });
    const { sim, group } = h,
      story = [],
      lost = new Set(),
      present = new Set();
    let quietSince = 0,
      second = 0,
      byHand = false;
    const step = () => {
      const was = sim.isOn(group);
      sim.wait(1);
      second++;
      if (was && !sim.isOn(group) && !byHand) {
        const where = `seed ${seed}, second ${second}: ${story.slice(-8).join(', ')}`;
        assert.equal(lost.size, 0, `off while a sensor is lost (${where})`);
        assert.equal(present.size, 0, `off while someone is there (${where})`);
        assert.ok(second - quietSince >= 119, `off only ${second - quietSince} s after activity (${where})`);
      }
      byHand = false;
    };
    const wait = (n) => {
      for (let i = 0; i < n; i++) step();
    };
    for (let i = 0; i < 60; i++) {
      const s = h.sensors[pick(sensors)],
        what = pick(10);
      if (what < 4 && !lost.has(s)) {
        story.push(`motion ${s}`);
        present.add(s);
        sim.motion(s, true);
        wait(1 + pick(40));
        sim.motion(s, false);
        present.delete(s);
        quietSince = second;
      } else if (what === 4 && !lost.has(s)) {
        story.push(`lost ${s}`);
        lost.add(s);
        sim.lose(s);
      } else if (what === 5 && lost.size) {
        const back = [...lost][0];
        story.push(`found ${back}`);
        const was = sim.isOn(group);
        sim.find(back);
        assert.equal(sim.isOn(group), was, `light changed when a sensor returned (seed ${seed})`);
        lost.delete(back);
        quietSince = second;
      } else if (what === 6) {
        const on = !sim.isOn(group);
        story.push(on ? 'on by hand' : 'off by hand');
        byHand = !on;
        sim.byHand(group, { on });
        if (on) quietSince = second;
      } else {
        const n = [1, 5, 29, 30, 31, 59, 60, 61, 119, 180, 239, 240, 241, 600][pick(14)];
        story.push(`wait ${n}`);
        wait(n);
      }
    }
    // When everyone has left and all sensors are back, it always ends dark.
    if (lost.size) quietSince = second;
    for (const s of lost) sim.find(s);
    lost.clear();
    // After "off by hand" it waits for a sensor to see someone; that is a choice.
    const phase = Object.values(sim.d.sensors).find((s) => s.name === `LA${group} phase`);
    if (phase.state.status === 7 && sim.isOn(group)) {
      sim.pass(h.sensors[0]);
      quietSince = second;
    }
    wait(13 * 60);
    assert.ok(!sim.isOn(group), `still on at the end (seed ${seed}: ${story.slice(-8).join(', ')})`);
    // And the next visit works normally.
    sim.pass(h.sensors[0]);
    if (!sim.isOn(group)) {
      wait(5);
      sim.pass(h.sensors[0]);
    }
    assert.ok(sim.isOn(group), `no light for the next visitor (seed ${seed}: ${story.slice(-8).join(', ')})`);
  }
});

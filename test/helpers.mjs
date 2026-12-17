import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { installRoom } from '../components/adaptive-sensor/install.mjs';
import { openStore } from '../lib/store.mjs';
import { SimulatedBridge } from './simulated-bridge.mjs';

export const settings = (extra = {}) => ({
  component: 'adaptive-sensor',
  room: 'Living room',
  day: { scenes: [{ from: '06:30', scene: 'Morning' }, { from: '08:00', scene: 'Day' }, { from: '16:00', scene: 'Evening' }] },
  night: { scene: 'Night' },
  onlyWhenDark: false,
  ...extra,
});
export function tempStore(t) {
  const root = fs.mkdtempSync(join(os.tmpdir(), 'lumihue-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return openStore(root);
}
// A home with another room in it, so "nothing else changed" means something.
export function home({ start, sensors = 1, forgetsContact, reverse } = {}) {
  const sim = new SimulatedBridge({ start, forgetsContact, reverse });
  sim.addRoom('Hall', { sensors: 1 });
  const group = sim.addRoom('Living room', { sensors });
  return { sim, group, bridge: sim.direct(), sensors: sim.motionSensors(group) };
}
export const noPause = async () => {};
export async function installed(t, { input = settings(), automation = true, ...options } = {}) {
  const h = home(options),
    store = tempStore(t);
  const automationId = automation ? h.sim.addAutomation(h.group) : null;
  const original = automation ? structuredClone(h.sim.automation(automationId).configuration) : null;
  await installRoom({ bridge: h.bridge, store, input, pause: noPause });
  return { ...h, store, automationId, original };
}

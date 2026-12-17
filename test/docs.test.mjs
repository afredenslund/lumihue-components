// The numbers and examples in the guides must stay true.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { PICTURES } from '../components/adaptive-sensor/images/draw.mjs';
import { planRoom } from '../components/adaptive-sensor/plan.mjs';
import { capture } from '../lib/snapshot.mjs';
import { home } from './helpers.mjs';

const guide = fs.readFileSync(new URL('../components/adaptive-sensor/README.md', import.meta.url), 'utf8');

test('the example settings work, and the table tells the right numbers', async () => {
  const example = JSON.parse(/```json\n([\s\S]*?)```/.exec(guide)[1]);
  for (const sensors of [1, 2, 3]) {
    const d = await capture(home({ sensors }).bridge),
      { problems, needs } = planRoom(d, example),
      plain = planRoom(d, { ...example, onlyWhenDark: false }).needs;
    assert.deepEqual(problems, []);
    assert.equal(needs.rules, plain.rules + 2);
    assert.equal(needs.sensors, plain.sensors + 1);
    assert.ok(guide.includes(`| ${sensors} | ${plain.rules} | ${plain.sensors} |`), `${sensors}: ${plain.rules} rules, ${plain.sensors} virtual sensors`);
  }
});

test('the pictures show the default times, and every picture in a guide exists', () => {
  const folder = new URL('../components/adaptive-sensor/images/', import.meta.url);
  assert.deepEqual(fs.readdirSync(folder).filter((f) => f.endsWith('.svg')).sort(), Object.keys(PICTURES).sort());
  for (const [name, svg] of Object.entries(PICTURES))
    assert.equal(fs.readFileSync(new URL(name, folder), 'utf8'), svg, `${name} is old: run images/draw.mjs`);
  for (const page of ['../README.md', '../components/adaptive-sensor/README.md']) {
    const url = new URL(page, import.meta.url),
      used = [...fs.readFileSync(url, 'utf8').matchAll(/(?:\]\(|src=")([^)"]+\.svg)/g)];
    assert.ok(used.length, page);
    for (const [, path] of used) assert.ok(fs.existsSync(new URL(path, url)), `${page}: ${path}`);
  }
});

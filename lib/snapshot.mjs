// Reads the whole bridge, and checks that nothing else was touched.
import { isDeepStrictEqual as same } from 'node:util';

const KINDS = ['config', 'capabilities', 'groups', 'lights', 'sensors', 'scenes', 'rules', 'resourcelinks'];

export async function capture(bridge) {
  const d = {};
  for (const kind of KINDS) d[kind] = await bridge.v1(kind);
  d.resources = (await bridge.v2('resource')).data;
  // `owner` and the whitelist are keys to the bridge. They must never be kept.
  delete d.config.whitelist;
  for (const kind of ['rules', 'resourcelinks', 'scenes'])
    for (const item of Object.values(d[kind])) delete item.owner;
  if (d.capabilities) delete d.capabilities.timezones;
  return d;
}

const pick = (value, keys) => Object.fromEntries(keys.map((k) => [k, value?.[k]]));
const VIEWS = {
  rules: (r) => pick(r, ['name', 'status', 'conditions', 'actions']),
  resourcelinks: (l) => pick(l, ['name', 'description', 'links']),
  scenes: (s) => pick(s, ['name', 'type', 'group', 'lights']),
  groups: (g) => pick(g, ['name', 'type', 'lights', 'sensors']),
  // Battery level and contact are readings, not settings.
  sensors: (s) => ({
    ...pick(s, ['name', 'type', 'modelid']),
    ...pick(s.config, ['on', 'sensitivity', 'tholddark', 'tholdoffset']),
  }),
};
const automations = (d) =>
  Object.fromEntries(
    d.resources
      .filter((r) => r.type === 'behavior_instance')
      .map((r) => [r.id, pick(r, ['enabled', 'configuration'])]),
  );

// Names everything that differs, apart from the listed ids.
export function differences(before, after, { ignore = {} } = {}) {
  const found = [];
  const compare = (kind, a, b, view) => {
    for (const id of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (ignore[kind]?.includes(id)) continue;
      if (!a[id] || !b[id] || !same(view(a[id]), view(b[id]))) found.push(`${kind}/${id}`);
    }
  };
  for (const [kind, view] of Object.entries(VIEWS)) compare(kind, before[kind], after[kind], view);
  compare('automations', automations(before), automations(after), (x) => x);
  return found;
}

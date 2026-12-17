// A Hue Bridge made of code: lights, sensors, rules and a clock you can wind
// forward. It follows behaviour observed on a real bridge where it matters here:
//  - a rule runs when its conditions go from false to true, not while they are
//  - every action is an event of its own, so the order of actions matters
//  - which of two rules runs first is not promised (`reverse` tries the other way)
//  - a lost sensor loses its presence value, and only the sensor restores it
//  - a loaded rule may not notice that a sensor is back (`forgetsContact`)
import { randomUUID } from 'node:crypto';

export const KEY = 'simulated-key-that-must-never-be-shown';
const LIMITS = { rules: 250, conditions: 1500, actions: 1000, sensors: 250, scenes: 200, resourcelinks: 64 };
const copy = (value) => structuredClone(value);
const tail = (address) => address.split('/').at(-1);
const ok = (success) => [{ success }];
const no = (type, address, description) => [{ error: { type, address, description } }];

export class SimulatedBridge {
  id = 'SIMULATED0000001';
  name = 'Simulated bridge';
  button = false;
  log = []; // every command that was accepted
  #now;
  #offset;
  #events = [];
  #before = new Map();
  #contact = new Map();
  #failures = [];

  // `start` is local time.
  constructor({ start = '2026-11-02T12:00:00', forgetsContact = true, reverse = false } = {}) {
    this.reverse = reverse;
    this.forgetsContact = forgetsContact;
    this.#offset = 3600000;
    this.#now = Date.parse(`${start}Z`) - this.#offset;
    this.d = {
      config: { name: this.name, bridgeid: this.id, modelid: 'BSB002', whitelist: { [KEY]: {} } },
      groups: { 0: { name: 'All', type: 'LightGroup', lights: [], sensors: [], state: { any_on: false } } },
      lights: {},
      sensors: {},
      scenes: {},
      rules: {},
      resourcelinks: {},
    };
    this.lightstates = {};
    this.resources = [];
    this.#clock();
  }

  // --- Building a home ---------------------------------------------------------
  #id(kind) {
    let n = 1;
    while (this.d[kind][n]) n++;
    return String(n);
  }
  #resource(type, body) {
    const resource = { id: randomUUID(), type, ...body };
    this.resources.push(resource);
    return resource;
  }
  addRoom(name, { lights = 2, sensors = 1, scenes = { Morning: 120, Day: 200, Evening: 90, Night: 10 } } = {}) {
    const id = this.#id('groups');
    const group = { name, type: 'Room', lights: [], sensors: [], state: { any_on: false } };
    this.d.groups[id] = group;
    const room = this.#resource('room', { id_v1: `/groups/${id}`, children: [], metadata: { name } });
    for (let i = 1; i <= lights; i++) {
      const light = this.#id('lights');
      this.d.lights[light] = { name: `${name} light ${i}`, state: { on: false, bri: 100 } };
      const device = this.#resource('device', { id_v1: `/lights/${light}`, metadata: { name: `${name} light ${i}` } });
      this.#resource('light', { id_v1: `/lights/${light}`, owner: { rid: device.id, rtype: 'device' } });
      room.children.push({ rid: device.id, rtype: 'device' });
      group.lights.push(light);
      this.d.groups[0].lights.push(light);
    }
    for (let i = 1; i <= sensors; i++) this.addSensor(id, sensors === 1 ? `${name} sensor` : `${name} sensor ${i}`);
    for (const [scene, bri] of Object.entries(scenes)) {
      const sid = `${name.slice(0, 3)}-${scene}`.replaceAll(' ', '');
      this.d.scenes[sid] = { name: scene, type: 'GroupScene', group: id, lights: [...group.lights], owner: KEY };
      this.lightstates[sid] = Object.fromEntries(group.lights.map((l) => [l, { on: true, bri }]));
      this.#resource('scene', { id_v1: `/scenes/${sid}`, metadata: { name: scene }, group: { rid: room.id, rtype: 'room' } });
    }
    return id;
  }
  addSensor(group, name) {
    const device = this.#resource('device', { metadata: { name } });
    const make = (type, v2, state, config = {}) => {
      const id = this.#id('sensors');
      this.d.sensors[id] = {
        name: `${name} ${v2}`,
        type,
        modelid: 'SML001',
        manufacturername: 'Signify Netherlands B.V.',
        uniqueid: randomUUID(),
        state: { ...state, lastupdated: this.utc },
        config: { on: true, reachable: true, battery: 90, ...config },
      };
      this.d.groups[group].sensors.push(id);
      this.#resource(v2, { id_v1: `/sensors/${id}`, owner: { rid: device.id, rtype: 'device' } });
      return id;
    };
    const motion = make('ZLLPresence', 'motion', { presence: false }, { sensitivity: 2 });
    make('ZLLLightLevel', 'light_level', { lightlevel: 8000 }, { tholddark: 16000, tholdoffset: 7000 });
    make('ZLLTemperature', 'temperature', { temperature: 2100 });
    this.d.groups[group].presence = { state: { presence: false, presence_all: false, lastupdated: this.utc } };
    return motion;
  }
  addAutomation(group, { name = 'Motion', slots, zone = false } = {}) {
    const room = this.resources.find((r) => r.type === 'room' && r.id_v1 === `/groups/${group}`);
    const target = zone
      ? this.#resource('zone', {
          metadata: { name: 'Zone' },
          children: this.d.groups[group].lights.map((l) => ({
            rid: this.resources.find((r) => r.type === 'light' && r.id_v1 === `/lights/${l}`).id,
            rtype: 'light',
          })),
        })
      : room;
    const scene = (n) => this.resources.find((r) => r.type === 'scene' && r.group.rid === room.id && r.metadata.name === n);
    const timeslots = (slots ?? [['06:30', 'Morning'], ['08:00', 'Day'], ['16:00', 'Evening'], ['23:00', 'Night']]).map(
      ([from, wanted]) => ({
        start_time: { type: 'time', time: { hour: Number(from.slice(0, 2)), minute: Number(from.slice(3)) } },
        on_motion: { recall_single: [{ action: { recall: { rid: scene(wanted).id, rtype: 'scene' } } }] },
        on_no_motion: { after: { minutes: 10 }, recall_single: [{ action: 'all_off' }] },
      }),
    );
    return this.#resource('behavior_instance', {
      enabled: true,
      status: 'running',
      metadata: { name },
      configuration: {
        motion: { motion_service: { rid: randomUUID(), rtype: 'motion' }, when: { timeslots }, where: [{ group: { rid: target.id, rtype: target.type } }] },
        light_level: { daylight: { daylight_sensitivity: { settings: { dark_threshold: 65534, offset: 7000 } } } },
      },
    }).id;
  }
  automation(id) {
    return this.resources.find((r) => r.id === id);
  }

  // --- Time, people and lamps ----------------------------------------------------
  get utc() {
    return new Date(this.#now).toISOString().slice(0, 19);
  }
  get localtime() {
    return new Date(this.#now + this.#offset).toISOString().slice(0, 19);
  }
  #clock() {
    this.d.config.UTC = this.utc;
    this.d.config.localtime = this.localtime;
  }
  wait(seconds) {
    for (let i = 0; i < seconds; i++) {
      this.#now += 1000;
      this.#clock();
      this.#events.push(new Set(['/config/localtime']));
      this.#run();
    }
  }
  waitUntil(time) {
    for (let i = 0; i < 1440 * 60 && this.localtime.slice(11, 16) !== time; i++) this.wait(1);
  }
  motionSensors(group) {
    return this.d.groups[group].sensors.filter((id) => this.d.sensors[id].type === 'ZLLPresence');
  }
  motion(id, presence) {
    this.#write(`/sensors/${id}/state`, { presence });
    this.#rooms(id);
    this.#run();
  }
  // Someone walks by: the sensor reports, and reports quiet ten seconds later.
  pass(id) {
    this.motion(id, true);
    this.wait(10);
    this.motion(id, false);
  }
  lose(id) {
    this.#write(`/sensors/${id}/config`, { reachable: false });
    this.#run();
    this.d.sensors[id].state = { presence: null, lastupdated: 'none' };
    this.#events.push(new Set([`/sensors/${id}/state/presence`, `/sensors/${id}/state/lastupdated`]));
    this.#run();
  }
  find(id, presence = false) {
    this.#write(`/sensors/${id}/config`, { reachable: true });
    this.#run();
    this.motion(id, presence);
  }
  configure(id, config) {
    this.#write(`/sensors/${id}/config`, config);
    this.#run();
  }
  lightLevel(group, level) {
    for (const id of this.d.groups[group].sensors)
      if (this.d.sensors[id].type === 'ZLLLightLevel') this.#write(`/sensors/${id}/state`, { lightlevel: level });
    this.#run();
  }
  // A switch, the app or a voice: on the bridge it is simply the group changing.
  byHand(group, body) {
    this.#group(group, body);
    this.#run();
  }
  isOn(group) {
    return this.d.groups[group].state.any_on;
  }
  levels(group) {
    return this.d.groups[group].lights.map((l) => (this.d.lights[l].state.on ? this.d.lights[l].state.bri : 0));
  }
  #rooms(sensor) {
    for (const [id, g] of Object.entries(this.d.groups))
      if (g.sensors.includes(sensor))
        this.#write(`/groups/${id}/presence/state`, {
          presence: this.motionSensors(id).some((s) => this.d.sensors[s].state.presence === true),
        });
  }
  #group(id, body) {
    const lights = this.d.groups[id].lights.map((l) => [l, this.d.lights[l].state]);
    if (body.scene)
      for (const [l, state] of lights) Object.assign(state, copy(this.lightstates[body.scene]?.[l] ?? {}));
    for (const [, state] of lights) {
      if (body.on !== undefined) state.on = body.on;
      if (body.bri !== undefined && state.on) state.bri = body.bri;
      if (body.bri_inc && state.on) state.bri = Math.min(254, Math.max(1, state.bri + body.bri_inc));
    }
    for (const [key, g] of Object.entries(this.d.groups))
      this.#write(`/groups/${key}/state`, { any_on: g.lights.some((l) => this.d.lights[l].state.on) });
  }

  // --- The rule engine -------------------------------------------------------------
  #get(address) {
    return address.split('/').filter(Boolean).reduce((o, k) => o?.[k], this.d);
  }
  #write(address, body) {
    const target = this.#get(address),
      changed = new Set();
    for (const [key, value] of Object.entries(body))
      if (target[key] !== value) {
        target[key] = value;
        changed.add(`${address}/${key}`);
        if (key === 'reachable')
          for (const seen of this.#contact.values())
            if (seen.has(`${address}/${key}`) && !(value && this.forgetsContact)) seen.set(`${address}/${key}`, value);
      }
    if (/^\/sensors\/[^/]+\/state$/.test(address)) {
      target.lastupdated = this.utc;
      changed.add(`${address}/lastupdated`);
    }
    this.#events.push(changed);
  }
  #load(id) {
    this.#before.delete(id);
    this.#contact.set(
      id,
      new Map(
        this.d.rules[id].conditions
          .filter((c) => c.address.endsWith('/config/reachable'))
          .map((c) => [c.address, this.#get(c.address)]),
      ),
    );
    this.#events.push(new Set());
  }
  #holds(id, { address, operator, value }, changed) {
    if (operator === 'dx') return changed.has(address);
    const seen = this.#contact.get(id),
      actual = seen?.has(address) ? seen.get(address) : this.#get(address);
    if (operator === 'eq') return String(actual) === value;
    if (operator === 'lt') return actual !== null && Number(actual) < Number(value);
    if (operator === 'gt') return actual !== null && Number(actual) > Number(value);
    if (operator === 'ddx') {
      const [h, m, s] = value.slice(2).split(':').map(Number);
      return this.#now - Date.parse(`${actual}Z`) >= (h * 3600 + m * 60 + s) * 1000;
    }
    const [from, to] = value.split('/').map((t) => t.slice(1)),
      time = actual.slice(11),
      inside = from < to ? time >= from && time < to : time >= from || time < to;
    return operator === 'in' ? inside : !inside;
  }
  #run() {
    for (let budget = 5000; this.#events.length; budget--) {
      if (!budget) throw Error('The rules keep triggering each other.');
      const changed = this.#events.shift(),
        due = [];
      for (const [id, rule] of Object.entries(this.d.rules)) {
        const now = rule.status === 'enabled' && rule.conditions.every((c) => this.#holds(id, c, changed));
        if (now && !this.#before.get(id)) due.push(rule);
        this.#before.set(id, now);
      }
      if (this.reverse) due.reverse();
      for (const rule of due) {
        rule.lasttriggered = this.utc;
        rule.timestriggered++;
        for (const action of rule.actions) this.#act(action.address.slice(1), action.body);
      }
    }
  }
  #act(path, body) {
    const [kind, id, part] = path.split('/');
    if (kind === 'groups' && part === 'action') this.#group(id, body);
    else if (kind === 'sensors' && part) this.#write(`/${path}`, body);
    else if (kind === 'scenes') {
      for (const l of this.d.scenes[id].lights) this.lightstates[id][l] = copy(this.d.lights[l].state);
    } else {
      Object.assign(this.d[kind][id], copy(body));
      if (kind === 'rules') this.#load(id);
    }
  }

  // --- What a program sees -----------------------------------------------------------
  // Makes the nth matching command fail, to test the way back.
  failOn(method, path, nth = 1) {
    this.#failures.push({ method, path, left: nth });
  }
  #left(kind) {
    const rules = Object.values(this.d.rules);
    if (kind === 'conditions' || kind === 'actions') return LIMITS[kind] - rules.reduce((n, r) => n + r[kind].length, 0);
    return LIMITS[kind] - Object.keys(this.d[kind]).length;
  }
  get capabilities() {
    const left = (kind) => ({ available: this.#left(kind), total: LIMITS[kind] });
    return {
      rules: { ...left('rules'), conditions: left('conditions'), actions: left('actions') },
      sensors: { ...left('sensors'), clip: left('sensors') },
      scenes: left('scenes'),
      resourcelinks: left('resourcelinks'),
    };
  }
  #reject(kind, body) {
    if (Buffer.byteLength(body.name ?? '') > 32) return no(7, `/${kind}/name`, 'invalid value for name');
    if (this.#left(kind) < 1) return no(301, `/${kind}`, 'no more space');
    const exists = (address) => {
      const [, k, id] = address.split('/');
      return k === 'config' || !!this.d[k]?.[id];
    };
    if (kind === 'rules') {
      if (!(body.conditions.length >= 1 && body.conditions.length <= 8)) return no(601, '/rules/conditions', 'bad conditions');
      if (!(body.actions.length >= 1 && body.actions.length <= 8)) return no(601, '/rules/actions', 'bad actions');
      const missing = [...body.conditions, ...body.actions].find((x) => !exists(x.address));
      if (missing) return no(608, '/rules/conditions', `${missing.address} does not exist`);
    }
    if (kind === 'resourcelinks' && (body.links.length > 64 || !body.links.every(exists)))
      return no(7, '/resourcelinks/links', 'invalid value for links');
    return null;
  }
  handle(method, path, body) {
    const failure = this.#failures.find((f) => f.method === method && f.path.test(path) && --f.left === 0);
    if (failure) return no(901, path, 'Internal error (simulated)');
    if (method !== 'GET') this.log.push({ method, path, body: copy(body) });
    const [kind, id, part] = path.split('/');
    if (method === 'GET') {
      if (kind === 'capabilities') return this.capabilities;
      return copy(id ? this.d[kind][id] : this.d[kind]);
    }
    if (method === 'POST') {
      const rejected = this.#reject(kind, body);
      if (rejected) return rejected;
      const fresh = this.#id(kind);
      this.d[kind][fresh] = { ...copy(body), owner: KEY };
      if (kind === 'sensors') {
        delete this.d.sensors[fresh].owner;
        this.d.sensors[fresh].state.lastupdated = 'none';
      }
      if (kind === 'scenes') {
        this.lightstates[fresh] = Object.fromEntries(body.lights.map((l) => [l, copy(this.d.lights[l].state)]));
      }
      if (kind === 'rules') {
        Object.assign(this.d.rules[fresh], { lasttriggered: 'none', timestriggered: 0 });
        this.#load(fresh);
        this.#run();
      }
      return ok({ id: fresh });
    }
    if (!this.d[kind]?.[id]) return no(3, `/${path}`, `resource, /${path}, not available`);
    if (method === 'DELETE') {
      delete this.d[kind][id];
      return ok(`/${path} deleted`);
    }
    this.#act(path, body);
    this.#run();
    return ok({ [`/${path}`]: part ?? 'updated' });
  }
  handleV2(method, path, body) {
    const failure = this.#failures.find((f) => f.method === method && f.path.test(path) && --f.left === 0);
    if (failure) return { errors: [{ description: 'Internal error (simulated)' }], data: [] };
    const [, type, id] = path.split('/');
    if (method === 'GET') return { errors: [], data: copy(this.resources.filter((r) => !type || r.type === type)) };
    const item = this.resources.find((r) => r.type === type && r.id === id);
    if (!item) return { errors: [{ description: 'Not Found' }], data: [] };
    this.log.push({ method, path, body: copy(body) });
    Object.assign(item, copy(body));
    return { errors: [], data: [{ rid: id, rtype: type }] };
  }
  // The same interface as lib/bridge.mjs, without a network.
  direct() {
    const check = async (answer) => {
      const errors = Array.isArray(answer) ? answer.filter((x) => x.error).map((x) => x.error) : (answer.errors ?? []);
      if (errors.length) throw Object.assign(Error(errors[0].description), { type: errors[0].type, code: 'REJECTED' });
      return answer;
    };
    return {
      id: this.id,
      v1: async (path, method = 'GET', body) => check(this.handle(method, path, body)),
      v2: async (path, method = 'GET', body) => check(this.handleV2(method, path, body)),
      close() {},
    };
  }
}

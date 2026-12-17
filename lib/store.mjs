// Private files on this computer: the bridge key and a copy of what was there
// before. Nothing here is needed for the light to work; the bridge runs alone.
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';

export function openStore(root = process.env.LUMIHUE_HOME || join(os.homedir(), '.lumihue')) {
  const folder = (...parts) => {
    const path = join(root, ...parts);
    fs.mkdirSync(path, { recursive: true, mode: 0o700 });
    return path;
  };
  const read = (path) => {
    try {
      return JSON.parse(fs.readFileSync(path, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  };
  const write = (path, value) => {
    fs.writeFileSync(`${path}.tmp`, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(`${path}.tmp`, path);
    return path;
  };
  return {
    root,
    access: () => read(join(root, 'bridge.json')),
    saveAccess: (value) => write(join(folder(), 'bridge.json'), value),
    room: (bridgeId, group) => read(join(root, bridgeId, `room-${group}.json`)),
    saveRoom: (bridgeId, group, value) => write(join(folder(bridgeId), `room-${group}.json`), value),
    forgetRoom: (bridgeId, group) =>
      fs.rmSync(join(root, bridgeId, `room-${group}.json`), { force: true }),
    saveBackup: (bridgeId, at, value) =>
      write(join(folder(bridgeId, 'backups'), `${at.replaceAll(':', '-')}.json`), value),
  };
}

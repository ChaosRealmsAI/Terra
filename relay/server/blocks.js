// The standalone Node.js process keeps the same expiring exclusions as the
// Worker. Only random link IDs and keyed invitation digests go on disk.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isID } from '../shared/wire.js';

export function fileBlocks(path) {
  const items = new Map();
  if (existsSync(path)) {
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(saved)) throw Error('中继撤销记录损坏');
    for (const [id, until] of saved) {
      if ((!isID(id) && !/^invite:[A-Za-z0-9+/]{43}=$/.test(id)) || !Number.isSafeInteger(until))
        throw Error('中继撤销记录损坏');
      items.set(id, until);
    }
  }
  function save() {
    const tmp = path + '.' + crypto.randomUUID() + '.tmp';
    writeFileSync(tmp, JSON.stringify([...items]), { mode: 0o600, flag: 'wx', flush: true });
    renameSync(tmp, path);
  }
  // Detect an unwritable data directory at startup, before admitting anyone.
  save();
  return {
    has: (id) => items.has(id),
    add(id, until) {
      items.set(id, until);
      save();
    },
    sweep(now) {
      const count = items.size;
      for (const [id, until] of items) if (until <= now) items.delete(id);
      if (count !== items.size) save();
    },
  };
}

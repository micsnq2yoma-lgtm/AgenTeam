import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

export function locked(file, fn) {
  const lock = file + '.lock-node';
  const fd = fs.openSync(lock, 'wx', 0o600);
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw Error('Expected regular file');
    return fn();
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(lock);
  }
}

export function replace(file, data) {
  const tmp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(tmp, data, { flag: 'wx', mode: 0o600, flush: true });
    for (let i = 0; ; i++) {
      try {
        fs.renameSync(tmp, file);
        break;
      } catch (error) {
        if (process.platform !== 'win32' || i >= 3 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

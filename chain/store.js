// Saves every accepted block to one file, in order. Balances aren't saved: the node works them out
// from the blocks when it starts, so a crash can't leave them half-changed.
//
// Each record is: length 4 | SHA-256 of the block 32 | block
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fdatasyncSync, fstatSync, ftruncateSync, linkSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';

const HEAD = 36;
const LONGEST_RECORD = 16_000_000; // bytes. No network has bigger blocks, so a longer length means a damaged file
const PIECE = 1_000_000; // bytes moved at a time when a damaged end is put aside
const sum = bytes => createHash('sha256').update(bytes).digest();

export function openStore(folder) {
  mkdirSync(folder, { recursive: true });
  const lock = join(folder, 'lock');
  takeLock(lock);
  // Opened for reading and writing (not for appending): Windows refuses to cut a file that was opened to append.
  // Every write says where it goes, so the file is still only ever added to at its end.
  const name = join(folder, 'blocks.dat');
  closeSync(openSync(name, 'a'));
  const file = openSync(name, 'r+');
  let end = fstatSync(file).size;

  const readAt = (at, length) => {
    const bytes = Buffer.alloc(length);
    for (let done = 0; done < length;) {
      const count = readSync(file, bytes, done, length - done, at + done);
      if (count === 0) return null;
      done += count;
    }
    return bytes;
  };
  const record = at => {
    const head = readAt(at, HEAD);
    const length = head?.readUInt32BE(0);
    if (!head || length > LONGEST_RECORD) return null;
    const bytes = readAt(at + HEAD, length);
    return bytes && sum(bytes).equals(head.subarray(4)) ? bytes : null;
  };
  // Moves everything after the last good block to its own file.
  const cutFrom = at => {
    const damaged = openSync(join(folder, `damaged-${at}-${Date.now()}.dat`), 'w');
    for (let from = at; from < end; from += PIECE) writeSync(damaged, readAt(from, Math.min(PIECE, end - from)));
    fdatasyncSync(damaged);
    closeSync(damaged);
    ftruncateSync(file, at);
    end = at;
  };

  let closed = false;
  return {
    *load() {
      for (let at = 0; at < end;) {
        const bytes = record(at);
        if (!bytes) return cutFrom(at);
        yield { place: at, bytes };
        at += HEAD + bytes.length;
      }
    },
    append(bytes) {
      if (closed) throw new Error('The saved chain is closed already.'); // its file number may belong to another file by now (1.2.7)
      const head = Buffer.alloc(HEAD);
      head.writeUInt32BE(bytes.length);
      sum(bytes).copy(head, 4);
      const whole = Buffer.concat([head, bytes]);
      for (let done = 0; done < whole.length;) done += writeSync(file, whole, done, whole.length - done, end + done);
      fdatasyncSync(file);
      const place = end;
      end += whole.length;
      return place;
    },
    read(place) {
      const bytes = record(place);
      if (!bytes) throw new Error('A saved block is damaged. Start the node again to repair it.');
      return bytes;
    },
    close() {
      if (closed) return;
      closed = true;
      closeSync(file);
      if (holder(lock) === process.pid) rmSync(lock, { force: true }); // never another node's (1.2.7)
    },
  };
}

// The lock holds its node's process number. It appears whole, with the number in it, so a second node never finds one that is still
// empty, and one that was left behind is cleared by one node at a time, which looks at it again first (1.2.7: two nodes that started at
// the same moment could both take the folder).
const holder = lock => { // the process number in a lock, 0 when it holds none
  try { const text = readFileSync(lock, 'utf8').trim(); return /^[1-9]\d{0,9}$/.test(text) ? Number(text) : 0; } catch { return 0; }
};
const isThere = error => { if (error.code !== 'EEXIST') throw error; return false; };
function putLock(lock) {
  const own = `${lock}.${process.pid}`;
  writeFileSync(own, String(process.pid));
  try {
    linkSync(own, lock); // only one can
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    try { writeFileSync(lock, String(process.pid), { flag: 'wx' }); return true; } catch (error) { return isThere(error); } // a disk without links
  } finally {
    rmSync(own, { force: true });
  }
}
function takeLock(lock) {
  const old = path => { try { return Date.now() - statSync(path).mtimeMs > 10_000; } catch { return false; } };
  const taken = () => { const id = holder(lock); return id ? isRunning(id) : existsSync(lock) && !old(lock); }; // no number: an older version may be writing it
  const clearing = `${lock}.clearing`;
  // A node stopped while it cleared an old lock leaves its .clearing behind: with its number in it, it goes at once, and an empty one
  // (from an older version) once it is 10 seconds old. Until then the node waits, so a start right after such a stop still works (1.2.7).
  const gone = () => { const id = holder(clearing); return id ? !isRunning(id) : old(clearing); };
  for (const end = Date.now() + 15_000; !putLock(lock);) {
    const id = holder(lock);
    if (taken()) {
      if (!id) throw new Error(`Another node is just starting in this folder: ${dirname(lock)}\nTry again in a few seconds. If no other node is there, delete the file ${lock}`);
      throw new Error(`Another node is already using this folder (process ${id}): ${dirname(lock)}\nStop that one first, or give this one a folder of its own with --folder. Only if process ${id} isn't a Nostra node, delete the file ${lock}`);
    }
    if (Date.now() > end) throw new Error(`The file ${lock} was left by a node that stopped, and it can't be cleared. If no other node uses this folder, delete it and the file ${clearing}`);
    let mine = false;
    try { writeFileSync(clearing, String(process.pid), { flag: 'wx' }); mine = true; } catch (error) { isThere(error); }
    if (mine) {
      try { if (!taken()) rmSync(lock, { force: true }); } finally { rmSync(clearing, { force: true }); }
    } else {
      if (gone()) rmSync(clearing, { force: true });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

function isRunning(id) {
  try {
    process.kill(id, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

import { readRotationState } from './log-rotation.js';

/**
 * Follow a log file that may be rotated underneath the reader.
 *
 * Rotation truncates in place, and the file can grow past the old position
 * before the reader looks again, with the same lines in the same places, so
 * neither length nor content is proof. Coodra's rotation publishes a counter
 * beside the log; a change means the file starts over. For a file replaced by
 * anything else the cursor also compares the first bytes and the bytes just
 * before its position.
 */

const HEAD_BYTES = 256;
const ANCHOR_BYTES = 64;

function readAt(fd: number, start: number, length: number): Buffer {
  const buffer = Buffer.alloc(Math.max(length, 0));
  const read = buffer.length === 0 ? 0 : readSync(fd, buffer, 0, buffer.length, start);
  return buffer.subarray(0, read);
}

export class LogCursor {
  readonly #path: string;
  #offset: number;
  #ino = 0;
  #head: Buffer = Buffer.alloc(0);
  #anchor: Buffer = Buffer.alloc(0);
  #generation: number;

  constructor(path: string, offset: number) {
    this.#path = path;
    this.#offset = offset;
    this.#generation = readRotationState(path).generation;
    this.#withFile((fd, _size, ino) => {
      this.#ino = ino;
      this.#head = readAt(fd, 0, Math.min(HEAD_BYTES, offset));
      const from = Math.max(0, offset - ANCHOR_BYTES);
      this.#anchor = readAt(fd, from, offset - from);
    });
  }

  get offset(): number {
    return this.#offset;
  }

  /** Bytes not yet consumed. Empty when there are none, the file is missing or it is mid-rotation. */
  pending(): Buffer {
    const empty = Buffer.alloc(0);
    const before = readRotationState(this.#path);
    if (before.rotating) return empty;
    const read = this.#withFile((fd, size, ino) => {
      const replaced =
        before.generation !== this.#generation ||
        size < this.#offset ||
        ino !== this.#ino ||
        !readAt(fd, 0, this.#head.length).equals(this.#head) ||
        !readAt(fd, this.#offset - this.#anchor.length, this.#anchor.length).equals(this.#anchor);
      const start = replaced ? 0 : this.#offset;
      return { replaced, ino, data: readAt(fd, start, size - start) };
    });
    // A rotation that happened during the read makes it meaningless; look again later.
    const after = readRotationState(this.#path);
    if (read === null || after.rotating || after.generation !== before.generation) return empty;
    if (read.replaced) {
      this.#offset = 0;
      this.#ino = read.ino;
      this.#generation = before.generation;
      this.#head = empty;
      this.#anchor = empty;
    }
    return read.data;
  }

  /** Mark the first `bytes` of the last `pending()` result as delivered. */
  consume(data: Buffer, bytes: number = data.length): void {
    const taken = data.subarray(0, bytes);
    if (this.#head.length < HEAD_BYTES && this.#head.length === this.#offset) {
      this.#head = Buffer.concat([this.#head, taken]).subarray(0, HEAD_BYTES);
    }
    this.#anchor = Buffer.from(Buffer.concat([this.#anchor, taken]).subarray(-ANCHOR_BYTES));
    this.#offset += taken.length;
  }

  #withFile<T>(use: (fd: number, size: number, ino: number) => T): T | null {
    let fd: number;
    try {
      fd = openSync(this.#path, 'r');
    } catch {
      return null;
    }
    try {
      const stat = fstatSync(fd);
      return use(fd, stat.size, stat.ino);
    } finally {
      closeSync(fd);
    }
  }
}

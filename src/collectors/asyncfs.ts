import * as fs from 'fs';
import { readFile } from 'fs/promises';

// Shared async /proc·/sys helpers.
//
// The whole collector layer reads Linux pseudo-files on every sampling tick.
// Doing that with the *sync* fs API is what pins the extension host's single
// main thread for the duration of a tick; every read below is `fs.promises` so
// the event loop stays free for the rest of the editor. A missing or unreadable
// file is the normal case (a proc entry that vanished between listing and
// reading, a controller that is not delegated), so these helpers resolve to
// null rather than throwing — callers degrade to "no figure" instead of error.

/** Read a procfs/sysfs text file, or null when it is missing/unreadable. */
export async function readText(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return null;
  }
}

export async function pathExists(file: string): Promise<boolean> {
  try {
    await fs.promises.access(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Map `items` through an async `fn` with a bounded number of in-flight reads.
 * /proc can hold hundreds of pids; firing one promise per file without a cap
 * would exhaust the thread pool and file-descriptor budget, so reads are paced.
 * Results keep their order; a rejected read is dropped (filtered as undefined).
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R | null | undefined>,
): Promise<R[]> {
  const out: R[] = [];
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < items.length) {
      const i = cursor++;
      const r = await fn(items[i]);
      if (r !== null && r !== undefined) {
        out.push(r);
      }
    }
  };
  const n = Math.max(1, Math.min(limit, items.length || 1));
  await Promise.all(Array.from({ length: n }, worker));
  return out;
}

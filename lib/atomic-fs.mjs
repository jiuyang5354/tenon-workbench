import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const RETRYABLE_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const IGNORABLE_FSYNC_CODES = new Set(['EINVAL', 'EPERM', 'ENOSYS', 'EROFS', 'EBADF']);
// 8 retries capped at ~1.3s total so shutdown timers never kill mid-rename
const RENAME_RETRY_DELAYS_MS = [15, 30, 55, 90, 140, 210, 310, 450];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Windows-safe strictly atomic file replacement:
 * 1. Creates a unique `.tmp` sibling with `wx` (and optional `mode`, e.g. `0o600`)
 * 2. Writes UTF-8 content and best-effort `fsync`s the descriptor
 * 3. Always closes the handle in `finally` before any `rename` or `unlink` (Windows lock safety)
 * 4. Retries `fs.rename` on transient `EPERM`/`EBUSY`/`EACCES` without ever falling back to
 *    non-atomic `fs.copyFile`, cleaning up the temp file on failure.
 */
export async function atomicWriteFile(filePath, content, options = {}) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const suffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  const tmpPath = `${filePath}.${suffix}.tmp`;
  const data = typeof content === 'string' ? content : String(content ?? '');
  const openMode = options.mode !== undefined ? options.mode : 0o666;

  let fh = null;
  let tmpCreated = false;
  try {
    try {
      fh = await fs.open(tmpPath, 'wx', openMode);
      tmpCreated = true;
      await fh.writeFile(data, 'utf8');
      try {
        await fh.sync();
      } catch (syncErr) {
        if (!IGNORABLE_FSYNC_CODES.has(syncErr?.code)) {
          throw syncErr;
        }
      }
    } finally {
      if (fh) {
        try {
          await fh.close();
        } catch {
          // Ignore secondary close error
        }
        fh = null;
      }
    }

    let lastErr = null;
    for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        await fs.rename(tmpPath, filePath);
        return;
      } catch (err) {
        lastErr = err;
        if (!RETRYABLE_FS_CODES.has(err?.code) || attempt === RENAME_RETRY_DELAYS_MS.length) {
          break;
        }
        const jitter = Math.floor(Math.random() * 12);
        await sleep(RENAME_RETRY_DELAYS_MS[attempt] + jitter);
      }
    }
    throw lastErr;
  } catch (err) {
    if (tmpCreated) {
      await fs.unlink(tmpPath).catch(() => {});
    }
    throw err;
  }
}

export async function atomicWriteJson(filePath, payload, options = {}) {
  return atomicWriteFile(filePath, JSON.stringify(payload, null, 2), options);
}

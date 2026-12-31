import { Worker } from 'node:worker_threads';
import { normalizePassword } from '@cipansor/shared';
import { config } from '@/config';
import type { PasswordWorkerRequest, PasswordWorkerResponse } from './password-worker';

/**
 * How many bcrypt workers may run at once. bcryptjs is pure JavaScript, so the
 * work is CPU-bound: four workers keep four concurrent logins from queueing
 * behind each other on the four-core target while still bounding how much CPU
 * the process can spend on hashing. See the PR for the measurements behind
 * this number.
 */
const MAX_WORKERS = 4;

interface Job {
  request: PasswordWorkerRequest;
  resolve: (value: string | boolean) => void;
  reject: (error: Error) => void;
}

interface Slot {
  worker: Worker;
  job: Job | null;
}

const slots = new Set<Slot>();
const queue: Job[] = [];
let nextId = 1;
let lastServedThreadId: number | null = null;

/**
 * Resolve the worker beside this module. Deriving it from `__filename` keeps
 * one source path for both runtimes: `src/lib/password.ts` under vitest and
 * `tsx watch`, `dist/lib/password.js` under `node dist/main.js`. Writing the
 * `.ts` name literally would break the build, because `tsc-alias` runs after
 * `tsc` and never copies files.
 */
export function resolvePasswordWorkerPath(from: string = __filename): string {
  return from.replace(/\.(ts|js)$/, '-worker.$1');
}

/**
 * `.ts` needs a loader to be executable; a compiled `.js` does not. The worker
 * inherits no `execArgv` from the parent because this list replaces it.
 */
export function resolvePasswordWorkerExecArgv(workerPath: string): string[] {
  return workerPath.endsWith('.ts') ? ['--import', 'tsx'] : [];
}

function workerError(error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(`Password worker failed: ${detail}`);
}

function createSlot(): Slot {
  const workerPath = resolvePasswordWorkerPath();
  const worker = new Worker(workerPath, {
    execArgv: resolvePasswordWorkerExecArgv(workerPath),
  });
  const slot: Slot = { worker, job: null };
  // A pool that stays alive after its last job would keep the API process and
  // short-lived CLI scripts from exiting. Every assignment refs it again.
  worker.unref();

  worker.on('message', (response: PasswordWorkerResponse) => {
    const job = slot.job;
    if (!job || response.id !== job.request.id) return;
    slot.job = null;
    if (response.ok) {
      lastServedThreadId = response.threadId;
      job.resolve(response.value);
    } else {
      job.reject(workerError(response.error));
    }
    if (queue.length === 0) worker.unref();
    drain();
  });

  worker.on('error', (error) => failSlot(slot, error));
  worker.on('exit', (code) => failSlot(slot, new Error(`exited with code ${code}`)));

  slots.add(slot);
  return slot;
}

function failSlot(slot: Slot, error: unknown): void {
  if (!slots.delete(slot)) return;
  const job = slot.job;
  slot.job = null;
  if (job) job.reject(workerError(error));
  void slot.worker.terminate().catch(() => undefined);
  drain();
}

function drain(): void {
  while (queue.length > 0) {
    let slot = [...slots].find((candidate) => candidate.job === null);
    if (!slot) {
      if (slots.size >= MAX_WORKERS) return;
      try {
        slot = createSlot();
      } catch (error) {
        const failed = queue.shift();
        if (failed) failed.reject(workerError(error));
        continue;
      }
    }
    const job = queue.shift();
    if (!job) return;
    slot.job = job;
    slot.worker.ref();
    try {
      slot.worker.postMessage(job.request);
    } catch (error) {
      slot.job = null;
      job.reject(workerError(error));
      failSlot(slot, error);
      return;
    }
  }
}

function submit<T extends string | boolean>(
  makeRequest: (id: number) => PasswordWorkerRequest
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const id = nextId++;
    queue.push({
      request: makeRequest(id),
      resolve: resolve as (value: string | boolean) => void,
      reject,
    });
    drain();
  });
}

/**
 * Thread id of the worker that served the most recent request. Main-thread
 * code reads `threadId === 0`, so the guard test asserts this is non-zero.
 */
export function lastPasswordWorkerThreadId(): number | null {
  return lastServedThreadId;
}

/**
 * Hash a password. NFC-normalised first (NIST SP 800-63B-4), so the same
 * characters typed on different keyboards hash alike; for ASCII it changes
 * nothing, so existing hashes still match. bcrypt itself runs in a worker
 * thread so a login never blocks the event loop.
 */
export async function hashPassword(password: string): Promise<string> {
  return submit<string>((id) => ({
    id,
    op: 'hash',
    password: normalizePassword(password),
    saltRounds: config.bcrypt.saltRounds,
  }));
}

/**
 * Compare password with hash, normalised the same way.
 */
export async function comparePassword(password: string, hash: string): Promise<boolean> {
  return submit<boolean>((id) => ({
    id,
    op: 'compare',
    password: normalizePassword(password),
    hash,
  }));
}

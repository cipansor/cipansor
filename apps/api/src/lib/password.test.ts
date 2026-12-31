import { describe, it, expect } from 'vitest';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { threadId } from 'node:worker_threads';
import bcrypt from 'bcryptjs';
import {
  hashPassword,
  comparePassword,
  lastPasswordWorkerThreadId,
  resolvePasswordWorkerExecArgv,
  resolvePasswordWorkerPath,
} from './password';

const PASSWORD = 'sawah hijau di kaki gunung';

describe('password hashing in a worker', () => {
  it('produces a $2b$ 60-character hash that plain bcrypt.compare accepts', async () => {
    const hash = await hashPassword(PASSWORD);

    expect(hash).toHaveLength(60);
    expect(hash).toMatch(/^\$2b\$10\$[./A-Za-z0-9]{53}$/);
    await expect(bcrypt.compare(PASSWORD, hash)).resolves.toBe(true);
    await expect(bcrypt.compare('salah', hash)).resolves.toBe(false);
    await expect(comparePassword(PASSWORD, hash)).resolves.toBe(true);
    await expect(comparePassword('salah', hash)).resolves.toBe(false);
  });

  it('accepts a hash created before the move to a worker', async () => {
    const legacy = await bcrypt.hash('kata sandi lama', 10);

    await expect(comparePassword('kata sandi lama', legacy)).resolves.toBe(true);
    await expect(comparePassword('bukan kata sandi', legacy)).resolves.toBe(false);
  });

  it('derives the worker beside this module and only loads tsx for TypeScript', () => {
    expect(resolvePasswordWorkerPath('/app/src/lib/password.ts')).toBe(
      '/app/src/lib/password-worker.ts'
    );
    expect(resolvePasswordWorkerPath('/app/dist/lib/password.js')).toBe(
      '/app/dist/lib/password-worker.js'
    );
    expect(resolvePasswordWorkerExecArgv('/app/src/lib/password-worker.ts')).toEqual([
      '--import',
      'tsx',
    ]);
    expect(resolvePasswordWorkerExecArgv('/app/dist/lib/password-worker.js')).toEqual([]);
  });

  it('hashes four passwords concurrently without blocking the event loop', async () => {
    // Warm every pool slot first: worker start-up must not be counted as the
    // cost of hashing.
    await Promise.all(Array.from({ length: 4 }, (_, i) => hashPassword(`${PASSWORD} warm ${i}`)));

    const singleStartedAt = performance.now();
    await hashPassword(`${PASSWORD} single`);
    const singleHashMs = performance.now() - singleStartedAt;
    expect(singleHashMs).toBeGreaterThan(0);

    const gaps: number[] = [];
    for (let round = 0; round < 3; round++) {
      const histogram = monitorEventLoopDelay({ resolution: 1 });
      histogram.enable();
      await Promise.all(
        Array.from({ length: 4 }, (_, i) => hashPassword(`${PASSWORD} ${round} ${i}`))
      );
      histogram.disable();

      // Fail hard rather than pass vacuously if the probe saw no samples.
      expect(histogram.count).toBeGreaterThan(0);
      gaps.push(histogram.max / 1e6);
    }

    // The primary guard: the hash really ran on another thread.
    const workerThreadId = lastPasswordWorkerThreadId();
    expect(workerThreadId).not.toBeNull();
    expect(workerThreadId).not.toBe(threadId);

    const longestGapMs = Math.max(...gaps);
    expect(longestGapMs).toBeLessThan(30);
    expect(longestGapMs).toBeLessThan(singleHashMs * 0.25);
  });
});

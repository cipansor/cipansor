import { describe, it, expect, vi } from 'vitest';

vi.mock('node:worker_threads', () => ({
  Worker: class {
    constructor() {
      throw new Error('worker unavailable');
    }
  },
  threadId: 0,
}));

import { hashPassword, comparePassword } from './password';

describe('password worker failure', () => {
  it('rejects instead of falling back to hashing in the main thread', async () => {
    await expect(hashPassword('kata sandi')).rejects.toThrow(/Password worker failed/);
    await expect(comparePassword('kata sandi', '$2b$10$abcdefghijklmnopqrstuv')).rejects.toThrow(
      /Password worker failed/
    );
  });
});

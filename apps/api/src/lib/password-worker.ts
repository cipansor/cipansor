/**
 * Standalone bcrypt worker. It must stay independent of the app: only
 * `node:worker_threads` and `bcryptjs`, no `@/` aliases and no
 * `@cipansor/shared`, so the compiled file can be spawned directly from
 * `dist/` without the rest of the module graph.
 */
import { parentPort, threadId } from 'node:worker_threads';
import bcrypt from 'bcryptjs';

export type PasswordWorkerRequest =
  | { id: number; op: 'hash'; password: string; saltRounds: number }
  | { id: number; op: 'compare'; password: string; hash: string };

export type PasswordWorkerResponse =
  | { id: number; ok: true; value: string | boolean; threadId: number }
  | { id: number; ok: false; error: string };

const port = parentPort;

if (!port) {
  throw new Error('password-worker must be started inside a worker thread');
}

port.on('message', (request: PasswordWorkerRequest) => {
  void (async () => {
    try {
      const value =
        request.op === 'hash'
          ? await bcrypt.hash(request.password, request.saltRounds)
          : await bcrypt.compare(request.password, request.hash);
      const response: PasswordWorkerResponse = { id: request.id, ok: true, value, threadId };
      port.postMessage(response);
    } catch (error) {
      const response: PasswordWorkerResponse = {
        id: request.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
      port.postMessage(response);
    }
  })();
});

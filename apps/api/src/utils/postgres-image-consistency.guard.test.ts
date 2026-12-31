import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * The PostgreSQL image CI and E2E run must be the one `docker-compose.yml` runs.
 *
 * A Dependabot bump moved only the compose image (postgres 16 -> 19, commit
 * `473664a8`) while the workflow service containers stayed on 16. Every PR
 * passed against a database three majors behind the one a self-hosted install
 * runs (`docs/DEPLOYMENT.md` -> "Recommended Method (Docker Compose)"), and
 * nothing failed, because nothing compared the two. This guard is that
 * comparison — when the compose tag moves, the workflows must move with it.
 *
 * Only the tag is compared, not the registry or the digest: the shipped compose
 * image is pinned to an `@sha256:…` digest (#1170) while the workflow services
 * stay on the tag, so the digest is stripped before comparing.
 */
const ROOT = resolve(__dirname, '../../../..');
const WORKFLOWS = ['.github/workflows/ci.yml', '.github/workflows/e2e-tests.yml'];
const MINIMUM_SERVICES: Record<string, number> = {
  '.github/workflows/ci.yml': 1,
  '.github/workflows/e2e-tests.yml': 2,
};

const POSTGRES_IMAGE = /^\s*image:\s*(postgres:[^\s#]+)\s*$/gm;

/** `postgres:19-alpine@sha256:…` → `postgres:19-alpine`. */
function tagOnly(image: string): string {
  return image.split('@')[0];
}

function postgresImages(file: string): string[] {
  return [...readFileSync(resolve(ROOT, file), 'utf8').matchAll(POSTGRES_IMAGE)].map((m) =>
    tagOnly(m[1])
  );
}

describe('the postgres image', () => {
  it('is declared once in docker-compose.yml', () => {
    expect(postgresImages('docker-compose.yml')).toHaveLength(1);
  });

  it('is the same tag in docker-compose.yml and every workflow service', () => {
    const [composeImage] = postgresImages('docker-compose.yml');

    for (const workflow of WORKFLOWS) {
      const images = postgresImages(workflow);
      expect(
        images.length,
        `${workflow} must declare at least ${MINIMUM_SERVICES[workflow]} postgres service(s)`
      ).toBeGreaterThanOrEqual(MINIMUM_SERVICES[workflow]);
      expect(
        images,
        `${workflow} runs ${images.join(', ')} but docker-compose.yml runs ${composeImage}`
      ).toEqual(images.map(() => composeImage));
    }
  });
});

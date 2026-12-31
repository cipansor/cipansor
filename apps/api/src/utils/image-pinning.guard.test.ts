import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';

/**
 * Every image that ships to production is pinned to a digest, not only a tag.
 *
 * The workflows already pin each `uses:` to a full commit SHA
 * (`github-actions-pinning.guard.test.ts`), but the images those workflows
 * build still arrived by tag — `node:26-alpine`, `nginx:1.31-alpine`,
 * `postgres:19-alpine`, `redis:8-alpine`. A tag is a movable pointer: the image
 * built next week is not the image tested this week, and nothing in the diff
 * shows it. A digest names the exact multi-arch index, so the bytes cannot be
 * swapped underneath a build.
 *
 * Scope is the images that are *shipped*: the three Dockerfile `FROM` images
 * (staging + production) and the compose services a self-hosted install runs.
 * The service containers the CI and E2E workflows run are deliberately left on
 * tags — they are not part of the artifact, and Dependabot does not move a
 * digest written into a workflow file (#1170).
 *
 * The guard keeps the pin from drifting back: Dependabot's docker updates write
 * `image:tag@sha256:…`, and a hand edit that drops the digest is invisible in a
 * diff a reviewer skims. The tag must stay next to the digest — Dependabot
 * reads it to know which release to move the digest to.
 */

const ROOT = resolve(__dirname, '..', '..', '..', '..');
const DOCKERFILES = ['apps/api/Dockerfile', 'apps/web/Dockerfile', 'deploy/azure/nginx/Dockerfile'];
const COMPOSE = 'docker-compose.yml';

/** `image:tag@sha256:<64 hex>` — the tag for Dependabot, the digest to lock it. */
const PINNED = /^[^\s@]+:[^\s@:]+@sha256:[0-9a-f]{64}$/;
/** `FROM [--platform=…] <image|stage> [AS <name>]`, case-insensitive per the spec. */
const FROM_LINE = /^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i;

/** The images a Dockerfile pulls; `FROM <stage>` is a build step, not an image. */
function dockerfileImages(file: string): { image: string; line: number }[] {
  const stages = new Set<string>();
  const images: { image: string; line: number }[] = [];
  readFileSync(resolve(ROOT, file), 'utf8')
    .split('\n')
    .forEach((text, index) => {
      const match = FROM_LINE.exec(text);
      if (!match) return;
      const [, ref, alias] = match;
      if (alias) stages.add(alias);
      if (ref === 'scratch' || stages.has(ref) || ref.startsWith('$')) return;
      images.push({ image: ref, line: index + 1 });
    });
  return images;
}

/** Every `image:` a compose service declares. */
function composeImages(): { image: string; service: string }[] {
  const doc = parse(readFileSync(resolve(ROOT, COMPOSE), 'utf8')) as {
    services?: Record<string, { image?: string }>;
  };
  return Object.entries(doc?.services ?? {}).flatMap(([service, definition]) =>
    typeof definition?.image === 'string' ? [{ image: definition.image, service }] : []
  );
}

describe('images that ship are pinned to a digest', () => {
  it('the scan reads the surfaces it guards', () => {
    for (const file of DOCKERFILES) {
      expect(
        dockerfileImages(file).length,
        `${file} has no image FROM — the guard would pass vacuously`
      ).toBeGreaterThan(0);
    }
    expect(
      composeImages().length,
      `${COMPOSE} declares no image — the guard would pass vacuously`
    ).toBeGreaterThan(1);
  });

  it('pins every Dockerfile base image to image:tag@sha256:<64 hex>', () => {
    const offenders: string[] = [];
    for (const file of DOCKERFILES) {
      for (const { image, line } of dockerfileImages(file)) {
        if (!PINNED.test(image)) offenders.push(`${file}:${line} ${image}`);
      }
    }
    expect(
      offenders,
      `these base images are movable (a tag without a digest):\n${offenders.join('\n')}`
    ).toEqual([]);
  });

  it('pins every docker-compose service image to image:tag@sha256:<64 hex>', () => {
    const offenders = composeImages()
      .filter(({ image }) => !PINNED.test(image))
      .map(({ service, image }) => `${COMPOSE} ${service}: ${image}`);
    expect(
      offenders,
      `these compose images are movable (a tag without a digest):\n${offenders.join('\n')}`
    ).toEqual([]);
  });

  it('the check fires on the tag form it exists to catch', () => {
    // A guard that cannot fail on the defect is not a guard.
    expect(PINNED.test('node:26-alpine')).toBe(false);
    expect(PINNED.test('postgres:19-alpine')).toBe(false);
    // A digest without the tag is not a pin either: Dependabot needs the tag.
    expect(PINNED.test(`node@sha256:${'a'.repeat(64)}`)).toBe(false);
    expect(PINNED.test(`node:26-alpine@sha256:${'a'.repeat(64)}`)).toBe(true);
    expect(PINNED.test(`docker.io/library/node:26-alpine@sha256:${'a'.repeat(64)}`)).toBe(true);
  });

  it('does not mistake a stage reference for an image', () => {
    const stages = new Set<string>();
    const seen: string[] = [];
    for (const text of [
      'FROM node:26-alpine AS base',
      'FROM base AS deps',
      'FROM base AS runner',
    ]) {
      const match = FROM_LINE.exec(text) as RegExpExecArray;
      const [, ref, alias] = match;
      if (alias) stages.add(alias);
      if (!stages.has(ref)) seen.push(ref);
    }
    expect(seen).toEqual(['node:26-alpine']);
  });
});

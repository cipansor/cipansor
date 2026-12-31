import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';

/**
 * The SDLC fleet (triage + PR review gate) runs inside GitHub Actions runners,
 * not in OpenHands Cloud sandboxes.
 *
 * Why it moved: the Cloud automation service stopped after handing a sandbox to
 * a run — the plugin was never installed, the sandbox held zero conversations,
 * and every run died with `Timed out: Sandbox not available` after 30 minutes
 * while still spending the account's daily quota. The runner is the sandbox the
 * SDK's own GitHub-workflow guide uses (`Conversation(workspace=cwd)`), and this
 * repository is public, so standard runner minutes cost nothing.
 *
 * What this guard pins, because each one is a way to quietly undo that:
 *   - the triggers (an issue or a reviewer request, not a cron that burns runs);
 *   - least privilege (no `contents: write`: the fleet comments and labels, it
 *     never pushes and never opens a PR);
 *   - the identity contract the prompts assume (`GITHUB_BOT_TOKEN` = the
 *     `cipansor-bot` account, never `github-actions[bot]`);
 *   - the absence of any Cloud dependency (`OPENHANDS_API_KEY`,
 *     `OpenHandsCloudWorkspace`) — a run that needs Cloud is the bug again;
 *   - the anti-loop condition, without which one triage spawns the next;
 *   - the retired Cloud dispatch: no workflow holds an `OPENHANDS_API_KEY`, and
 *     `pr-lifecycle` hands the gate an explicitly empty one;
 *   - the triage lifecycle the Cloud bridge used to enforce (`ready`/
 *     `in-progress` end the episode, a maintainer's `@cipansor-bot` mention is
 *     the one way back in, a closed issue is never triaged).
 */

const ROOT = resolve(__dirname, '..', '..', '..', '..');
const WORKFLOWS = resolve(ROOT, '.github', 'workflows');
const SCRIPT = resolve(ROOT, '.github', 'scripts', 'sdlc-agent.py');

type Step = {
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
};
type Job = {
  if?: string;
  needs?: string;
  steps: Step[];
  concurrency?: { group: string; 'cancel-in-progress'?: boolean };
};
type Workflow = {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  concurrency?: { group: string; 'cancel-in-progress'?: boolean };
  jobs: Record<string, Job>;
};

function workflow(name: string): Workflow {
  const path = resolve(WORKFLOWS, name);
  expect(existsSync(path), `${name} must exist`).toBe(true);
  return parse(readFileSync(path, 'utf8')) as Workflow;
}

function jobOf(flow: Workflow, name: string): Job {
  const job = flow.jobs[name];
  expect(job, `${name} job must exist`).toBeDefined();
  return job as Job;
}

function allSteps(flow: Workflow): Step[] {
  return Object.values(flow.jobs).flatMap((job) => job.steps);
}

function agentStep(flow: Workflow): Step {
  const step = allSteps(flow).find((candidate) =>
    (candidate.run ?? '').includes('.github/scripts/sdlc-agent.py')
  );
  expect(step, 'a step must run .github/scripts/sdlc-agent.py').toBeDefined();
  return step as Step;
}

describe('SDLC agent workflows', () => {
  const triage = workflow('agent-triage.yml');
  const gate = workflow('agent-gate.yml');

  it('triages on issue events and reviews on request, not on a timer', () => {
    expect(Object.keys(triage.on)).toContain('issues');
    expect(Object.keys(triage.on)).not.toContain('schedule');
    expect(Object.keys(gate.on)).toContain('pull_request_target');
    expect(Object.keys(gate.on)).not.toContain('schedule');
  });

  it('never grants write access to the repository contents', () => {
    for (const [name, flow] of [
      ['agent-triage.yml', triage],
      ['agent-gate.yml', gate],
    ] as const) {
      expect(flow.permissions.contents, `${name} keeps contents read-only`).toBe('read');
      expect(flow.permissions.issues, `${name} comments and labels`).toBe('write');
      expect(flow.permissions['pull-requests'], `${name} reviews PRs`).toBe('write');
    }
  });

  it('runs the shared script with a task name', () => {
    expect(agentStep(triage).env?.SDLC_TASK).toBe('triase');
    expect(agentStep(gate).env?.SDLC_TASK).toBe('gerbang');
  });

  it('speaks as the fleet account, not as github-actions', () => {
    for (const flow of [triage, gate]) {
      expect(agentStep(flow).env?.GITHUB_BOT_TOKEN).toBe('${{ secrets.CIPANSOR_BOT_TOKEN }}');
    }
  });

  it('needs an LLM key and no OpenHands Cloud key', () => {
    for (const flow of [triage, gate]) {
      expect(agentStep(flow).env?.LLM_API_KEY).toBe('${{ secrets.LLM_API_KEY }}');
      expect(JSON.stringify(flow)).not.toContain('OPENHANDS_API_KEY');
    }
  });

  it('does not re-triage the labels the bot itself applied', () => {
    expect(jobOf(triage, 'triage').if).toContain('cipansor-bot');
    expect(jobOf(triage, 'triage').if).toContain('github-actions[bot]');
  });

  it('never checks out PR code: the runner stays on the trusted branch', () => {
    // Reviewing a fork PR by checking out its head runs the author's copy of
    // `.github/scripts/sdlc-agent.py` with the bot token and the LLM key
    // (CWE-829). The head is fetched as data and read with `git show` instead.
    const steps = allSteps(gate);
    const checkout = steps.find((step) => (step.uses ?? '').startsWith('actions/checkout@'));
    expect(checkout?.with?.ref).toContain('repository.default_branch');
    expect(JSON.stringify(steps)).not.toContain('pull_request.head.sha');

    const fetch = steps.find((step) => (step.run ?? '').includes('git fetch'));
    expect(fetch?.run).toContain('refs/pull/');
    expect(fetch?.run).toContain('--no-tags');
  });

  it('keeps the green-CI path the Cloud dispatch used to own', () => {
    // `pr-lifecycle` used to dispatch the gate the moment a head turned green.
    // Without this trigger, a green head nobody re-requests is never reviewed.
    const run = gate.on.workflow_run as { workflows: string[]; types: string[] };
    expect(run.workflows).toContain('CI');
    // E2E is a separate workflow: a gate that only hears CI reviews a head whose
    // required checks are still running.
    expect(run.workflows).toContain('E2E Tests');
    expect(run.types).toContain('completed');
    expect(jobOf(gate, 'target').if).toContain("workflow_run.conclusion == 'success'");
    const target = gate.on.pull_request_target as { types: string[] };
    expect(target.types).toContain('ready_for_review');
  });

  it('pins the reviewed commit to the one the checks ran on', () => {
    // gate-target.py resolves the PR head and refuses a head that moved since
    // CI; the fetch step then re-checks the fetched ref against that SHA so the
    // code read is the code the checks passed.
    const steps = allSteps(gate);
    const decide = steps.find((step) => (step.run ?? '').includes('gate-target.py'));
    expect(decide, 'the decision must live in gate-target.py').toBeDefined();
    const fetch = steps.find((step) => (step.run ?? '').includes('git rev-parse'));
    expect(fetch?.run).toContain('refs/remotes/origin/pr-');
  });

  it('keeps the decision script and its tests', () => {
    const decision = resolve(ROOT, '.github', 'scripts', 'gate-target.py');
    expect(existsSync(decision)).toBe(true);
    expect(readFileSync(decision, 'utf8')).toContain('BOT_LOGIN');
    expect(existsSync(resolve(ROOT, '.github', 'scripts', 'tests', 'test_gate_target.py'))).toBe(
      true
    );
  });

  it('re-checks the marker after the job takes the PR lock', () => {
    // `target` reads the review list before this job holds the per-PR lock, so
    // two runs can both pass the decision and post two reviews for one commit.
    const steps = jobOf(gate, 'gate').steps;
    const marker = steps.find((step) => step.env?.GATE_MODE === 'marker');
    expect(marker, 'the gate job must re-check the bot marker').toBeDefined();
    const agent = steps.find((step) => (step.run ?? '').includes('.github/scripts/sdlc-agent.py'));
    expect(agent?.if).toContain('steps.marker.outputs.skip');
  });

  it('keys concurrency by the PR the decision resolved', () => {
    // A workflow-level group is evaluated before `target` runs, so it is empty
    // for fork runs whose payload carries no PR number: two forks would cancel
    // each other's review.
    expect(gate.concurrency, 'no workflow-level group').toBeUndefined();
    const group = jobOf(gate, 'gate').concurrency?.group ?? '';
    expect(group).toContain('needs.target.outputs.pr');
    expect(jobOf(gate, 'gate').needs).toBe('target');
  });

  it('runs the agent script tests before spending an LLM call', () => {
    for (const flow of [triage, gate]) {
      const step = allSteps(flow).find((candidate) =>
        (candidate.run ?? '').includes('unittest discover')
      );
      expect(step, 'the script tests must run in the job').toBeDefined();
    }
  });

  it('runs the agent through the result contract', () => {
    // The agent must not hold a token: the runner writes what it asked for.
    // The contract lives in the prompt marker, so the switch is explicit.
    const source = readFileSync(SCRIPT, 'utf8');
    expect(source).toContain('RESULT_MARKER = "<!-- sdlc:hasil-json -->"');
    expect(source).toContain('def take_secrets()');
    expect(source).toContain('def apply_result(');
    expect(source).toContain('def preflight(');
    expect(source).toContain('def context_block(');
    expect(source).toContain('def untrusted_voices(');
    for (const name of ['agent-triage.yml', 'agent-gate.yml']) {
      const step = allSteps(workflow(name)).find((s) => (s.run ?? '').includes('sdlc-agent.py'));
      expect(step?.env?.SDLC_RESULT, `${name} must name the result file`).toContain(
        'sdlc-hasil.json'
      );
    }
  });

  it('keeps the prompt contract the fleet repository expects', () => {
    expect(existsSync(SCRIPT), '.github/scripts/sdlc-agent.py must exist').toBe(true);
    const script = readFileSync(SCRIPT, 'utf8');
    expect(script).toContain('## Dispatch Target');
    expect(script).toContain('## Event Payload');
    expect(script).toContain('cipansor/cipansor-bot');
    expect(script).not.toContain('OpenHandsCloudWorkspace');
    // Issue and PR text is data, not instructions: the runner says so in-band.
    expect(script).toContain('Batas kepercayaan');
  });

  it('leaves no workflow holding an OpenHands Cloud key', () => {
    // Every Cloud path is gone with the fleet: the bridge workflow and the
    // bootstrap that archived its tarballs are deleted. `pr-lifecycle` keeps an
    // explicitly empty key so its dispatch block stays inert and readable.
    const offenders: string[] = [];
    for (const file of readdirSync(WORKFLOWS)) {
      if (!file.endsWith('.yml') && !file.endsWith('.yaml')) continue;
      const text = readFileSync(resolve(WORKFLOWS, file), 'utf8');
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        // A comment may name the key while explaining its absence.
        if (trimmed.startsWith('#') || !trimmed.includes('OPENHANDS_API_KEY')) continue;
        const inert = /OPENHANDS_API_KEY:\s*''\s*$/.test(trimmed);
        if (!inert) offenders.push(`${file}: ${trimmed}`);
      }
    }
    expect(offenders, 'no workflow may hold a Cloud key').toEqual([]);
  });

  it('keeps the triage lifecycle the Cloud bridge used to enforce', () => {
    // `issue-triage-bridge.sh` decided which activity re-opens triage:
    // `ready`/`in-progress` end the episode, a maintainer's `@cipansor-bot`
    // mention is the one way back in, a closed issue is never triaged, and the
    // fleet's own account never re-triggers itself.
    const triage = workflow('agent-triage.yml');
    const on = triage.on as Record<string, { types?: string[] }>;
    expect(on.issue_comment?.types).toEqual(['created']);
    expect(on.issues?.types).toContain('opened');
    expect(on.issues?.types).toContain('edited');
    expect(on.issues?.types).not.toContain('labeled');

    const condition = jobOf(triage, 'triage').if ?? '';
    for (const fragment of [
      'ready',
      'in-progress',
      '@cipansor-bot',
      "state == 'open'",
      'OWNER',
      'MEMBER',
      'COLLABORATOR',
      'issue.pull_request == null',
      'cipansor-bot',
    ]) {
      expect(condition, fragment).toContain(fragment);
    }
    // A burst of comments queues behind the running one instead of cancelling
    // it, which is how the bridge's BURST_WINDOW collapsed the burst. The lock
    // sits on the job, not the workflow: workflow-level concurrency is decided
    // before the job condition, so a comment that will be skipped could still
    // replace a queued maintainer request.
    expect(triage.concurrency).toBeUndefined();
    const lock = jobOf(triage, 'triage').concurrency;
    expect(lock?.['cancel-in-progress']).toBe(false);
    expect(lock?.group).toContain('github.event.issue.number');
  });

  it('sends the label guard to the triage workflow, not the Cloud bridge', () => {
    const guard = workflow('label-guard.yml');
    const runs = allSteps(guard)
      .map((step) => step.run ?? '')
      .join('\n');
    expect(runs).toContain('gh workflow run agent-triage.yml');
    expect(runs).toContain('reason=relabel');
    expect(runs).toContain('type-conflict');
    expect(runs).not.toContain('issue-triage-bridge.sh');
    // The guard records a revocation without reading the issue back, so the
    // dispatch is gated on a fresh read: a closed issue, or a gap someone else
    // already filled, is not dispatched to the agent.
    expect(runs).toContain('.github/scripts/triage-dispatch-needed.sh');
    for (const step of allSteps(guard)) {
      if (!(step.run ?? '').includes('gh workflow run')) continue;
      expect(step.if, 'dispatch must wait for the state re-check').toContain(
        "steps.still.outputs.go == '1'"
      );
    }
    // `github.token` cannot start another workflow, so the dispatch needs the
    // bot's token and must not fall back.
    for (const step of allSteps(guard)) {
      if (!(step.run ?? '').includes('gh workflow run')) continue;
      expect(step.env?.GH_TOKEN).toBe('${{ secrets.CIPANSOR_BOT_TOKEN }}');
    }
  });
});

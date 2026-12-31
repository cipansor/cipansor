import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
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
 *   - the retired Cloud dispatch: the triage bridge has no schedule left, and
 *     `pr-lifecycle` hands the gate no key, so neither can dispatch a run.
 */

const ROOT = resolve(__dirname, '..', '..', '..', '..');
const WORKFLOWS = resolve(ROOT, '.github', 'workflows');
const SCRIPT = resolve(ROOT, '.github', 'scripts', 'sdlc-agent.py');

type Step = {
  uses?: string;
  run?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
};
type Workflow = {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: Record<string, { if?: string; steps: Step[] }>;
};

function workflow(name: string): Workflow {
  const path = resolve(WORKFLOWS, name);
  expect(existsSync(path), `${name} must exist`).toBe(true);
  return parse(readFileSync(path, 'utf8')) as Workflow;
}

function jobOf(flow: Workflow): { if?: string; steps: Step[] } {
  const jobs = Object.values(flow.jobs);
  expect(jobs).toHaveLength(1);
  return jobs[0];
}

function agentStep(flow: Workflow): Step {
  const step = jobOf(flow).steps.find((candidate) =>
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
    expect(jobOf(triage).if).toContain('cipansor-bot');
    expect(jobOf(triage).if).toContain('github-actions[bot]');
  });

  it('never checks out PR code: the runner stays on the trusted branch', () => {
    // Reviewing a fork PR by checking out its head runs the author's copy of
    // `.github/scripts/sdlc-agent.py` with the bot token and the LLM key
    // (CWE-829). The head is fetched as data and read with `git show` instead.
    const steps = jobOf(gate).steps;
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
    expect(jobOf(gate).if).toContain("workflow_run.conclusion == 'success'");
    const target = gate.on.pull_request_target as { types: string[] };
    expect(target.types).toContain('ready_for_review');
  });

  it('pins the reviewed commit to the one the checks ran on', () => {
    // gate-target.py resolves the PR head and refuses a head that moved since
    // CI; the fetch step then re-checks the fetched ref against that SHA so the
    // code read is the code the checks passed.
    const steps = jobOf(gate).steps;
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

  it('runs the agent script tests before spending an LLM call', () => {
    for (const flow of [triage, gate]) {
      const step = jobOf(flow).steps.find((candidate) =>
        (candidate.run ?? '').includes('unittest discover')
      );
      expect(step, 'the script tests must run in the job').toBeDefined();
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

  it('leaves no path that dispatches an OpenHands Cloud run', () => {
    const bridge = workflow('issue-triage-bridge.yml');
    expect(Object.keys(bridge.on)).not.toContain('schedule');

    const lifecycle = workflow('pr-lifecycle.yml');
    const env = jobOf(lifecycle).steps.find((step) => step.env)?.env ?? {};
    expect(env.OPENHANDS_API_KEY).toBe('');
  });
});

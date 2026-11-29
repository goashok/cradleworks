// Related repositories Verify starts while a project's tests run (`verify.services`): each from
// its own checkout at a known commit, never from the image, so the tests talk to the code the
// work item actually changed.

import type { RepoRef, Sandbox, SandboxHandle, SandboxProcess, SourceControl } from '@cradleworks/interfaces';
import { join } from 'node:path';
import type { ServiceConfig } from '../config/types.ts';
import type { ServiceRun } from '../domain/types.ts';
import { tail } from './verify.ts';

/** Lines of a service's output kept for the log and for a failure's reason. */
const OUTPUT_LINES = 40;

export interface ServiceToStart {
  config: ServiceConfig;
  repo: RepoRef;
  /** The branch it is checked out from. */
  ref: string;
}

export interface StartedServices {
  /** What each service was started from: shown with the evidence. */
  runs: ServiceRun[];
  /** Stops every service and starts it again from the same checkout, for tests that need a fresh one. */
  restart(): Promise<void>;
  /** Stops every service and removes its copy. Safe to call twice. */
  stop(): Promise<void>;
}

interface Running {
  run: ServiceRun;
  config: ServiceConfig;
  dir: string;
  proc?: SandboxProcess | undefined;
  output: string[];
}

/**
 * Clones each service on the host into the reference folder, copies it inside the sandbox to a
 * folder of its own outside the checkout (so the project's own tools never see it, and the
 * sandbox's user can write to it), runs its setup, starts it and waits until `ready` answers.
 * Throws, with the service's output, if one can't be started; whatever started is stopped.
 */
export async function startServices(deps: { sandbox: Sandbox; sourceControl: SourceControl }, handle: SandboxHandle, services: ServiceToStart[]): Promise<StartedServices> {
  const root = `/tmp/cradleworks-services-${handle.id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40)}`;
  const running: Running[] = [];
  const sh = (script: string, env: Record<string, string> = {}, timeoutSeconds = 120) => deps.sandbox.exec(handle, ['sh', '-c', script], { env, timeoutSeconds });

  const launch = async (r: Running) => {
    r.output = [];
    r.proc = await deps.sandbox.spawn(handle, ['sh', '-c', `cd ${quote(r.dir)} && { ${r.config.start}\n} 2>&1`], { env: r.config.env });
    const proc = r.proc;
    void (async () => {
      for await (const line of proc.lines) {
        r.output.push(line);
        if (r.output.length > OUTPUT_LINES * 4) r.output.splice(0, r.output.length - OUTPUT_LINES);
      }
    })().catch(() => undefined);
    let ended = false;
    void proc.result.then(() => (ended = true), () => (ended = true));
    const started = Date.now();
    const deadline = started + r.config.timeoutSeconds * 1000;
    for (;;) {
      if (ended) throw new Error(`${r.run.repo} stopped before it was ready (\`${r.config.start}\`):\n${tail(r.output.join('\n'), OUTPUT_LINES)}`);
      const probe = await sh(PROBE, { CRADLEWORKS_READY_URL: r.config.ready }, 10);
      if (probe.exitCode === 0) break;
      if (Date.now() > deadline) throw new Error(`${r.run.repo} did not answer at ${r.config.ready} within ${r.config.timeoutSeconds} s:\n${tail(r.output.join('\n'), OUTPUT_LINES)}`);
      await new Promise((done) => setTimeout(done, 500));
    }
    r.run.readyMs = Date.now() - started;
  };

  const stop = async () => {
    for (const r of running) {
      await r.proc?.kill().catch(() => undefined);
      r.proc = undefined;
    }
  };

  try {
    for (const s of services) {
      const name = s.config.repo;
      const hostDir = join(handle.contextPath, 'services', name);
      await deps.sourceControl.clone(s.repo, hostDir, { ref: s.ref, depth: 1 });
      const dir = `${root}/${name}`;
      const copied = await sh(`mkdir -p ${quote(root)} && rm -rf ${quote(dir)} && cp -R ${quote(`${handle.contextSandboxPath}/services/${name}`)} ${quote(dir)} && git -C ${quote(dir)} rev-parse HEAD`);
      const commit = copied.stdout.trim().split('\n').at(-1) ?? '';
      if (copied.exitCode !== 0 || !/^[0-9a-f]{7,64}$/.test(commit)) throw new Error(`could not set up ${name}'s checkout: ${(copied.stderr || copied.stdout).trim().slice(0, 300)}`);
      const r: Running = { run: { repo: name, ref: s.ref, commit }, config: s.config, dir, output: [] };
      running.push(r);
      if (s.config.setup) {
        const setup = await sh(`cd ${quote(dir)} && { ${s.config.setup}\n} 2>&1`, s.config.env, s.config.timeoutSeconds);
        if (setup.exitCode !== 0) throw new Error(`${name}'s setup (\`${s.config.setup}\`) ${setup.timedOut ? `took more than ${s.config.timeoutSeconds} s` : `failed with exit code ${setup.exitCode}`}:\n${tail(`${setup.stdout}\n${setup.stderr}`, OUTPUT_LINES)}`);
      }
      await launch(r);
    }
  } catch (error) {
    await stop();
    await sh(`rm -rf ${quote(root)}`).catch(() => undefined);
    throw error;
  }

  let stopped = false;
  return {
    runs: running.map((r) => r.run),
    async restart() {
      await stop();
      for (const r of running) await launch(r);
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      for (const r of running) r.run.outputTail = tail(r.output.join('\n'), OUTPUT_LINES);
      await stop();
      await sh(`rm -rf ${quote(root)}`).catch(() => undefined);
    },
  };
}

/** True once the address answers with anything short of a server error: curl, wget or node, whichever the image has. */
const PROBE = [
  'u="$CRADLEWORKS_READY_URL"',
  'if command -v curl >/dev/null 2>&1; then c=$(curl -s -o /dev/null -w "%{http_code}" --max-time 3 "$u"); [ "$c" -ge 200 ] 2>/dev/null && [ "$c" -lt 500 ]',
  'elif command -v node >/dev/null 2>&1; then node -e "fetch(process.env.CRADLEWORKS_READY_URL,{signal:AbortSignal.timeout(3000)}).then(r=>process.exit(r.status<500?0:1),()=>process.exit(1))"',
  'elif command -v wget >/dev/null 2>&1; then wget -q -O /dev/null -T 3 "$u"',
  'else exit 2; fi',
].join('\n');

function quote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

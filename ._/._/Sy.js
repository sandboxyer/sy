import Config from "./Config/Config.js";
import SyAPP from "../SyAPP.js";
import SyDB from "../SyDB.js";
import SyPM from '../SyPM.js'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createHash } from 'crypto'
import { execFileSync } from 'child_process'
import { fileURLToPath } from 'url'

const SYAPP_JS = fileURLToPath(new URL('../SyAPP.js', import.meta.url));

class SyInstances {
  static Model = SyDB.Model('SyInstances', {
    Name: { required: true, type: 'string', default: 'Draft' },
    Main: { required: true, type: 'boolean', default: true },
    OwnerID: { required: false, type: 'string' },
    Type: { required: false },
    Running: { required: true, type: 'boolean', default: true },
    Status: { required: true, type: 'string', default: 'Online' },
    ProcessId: { required: false, type: 'string', default: null },
    ProcessType: { required: false, type: 'string', default: null },
    ProcessSource: { required: false, type: 'string', default: null },
    ProcessWorkdir: { required: false, type: 'string', default: null }
  });
}

// ================================================================
// SyRun — high-level process layer (SyDB-backed)
// ================================================================
// FullBG keeps the process alive; SyRun decides WHETHER it may run and
// WHO may drive it. One SyRuns row per instance holds:
//   Enabled      desired state (false = FullBG is never called)
//   Locked       locked UI (only the Enter button is shown)
//   Daemon /
//   AutoRestart  process options forwarded to FullBG
//   Owner +
//   LeaseUntil   a renewable lease, so two sessions sharing the same
//                database never spawn / drive the same process
// ================================================================
class SyRuns {
  static Model = SyDB.Model('SyRuns', {
    InstanceId: { required: true, type: 'string', indexed: true },
    Enabled: { required: true, type: 'boolean', default: false },
    Locked: { required: true, type: 'boolean', default: false },
    Daemon: { required: true, type: 'boolean', default: false },
    AutoRestart: { required: true, type: 'boolean', default: false },
    Owner: { required: false, type: 'string', default: '' },
    LeaseUntil: { required: false, type: 'string', default: '0' }
  });
}

class SyRun {
  static LEASE_MS = 10000;
  static owner = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  static _held = new Map();

  /** Run record of an instance (created on first use, duplicates healed). */
  static async get(instanceId) {
    const key = String(instanceId);
    let found = await SyRuns.Model.find({ InstanceId: key });
    if (!found || found.length === 0) {
      await SyRuns.Model.create({ InstanceId: key });
      found = await SyRuns.Model.find({ InstanceId: key });
    }
    for (const extra of (found || []).slice(1)) {
      try { await SyRuns.Model.delete(extra._id); } catch (_) { /* ignore */ }
    }
    return (found && found[0]) || {
      InstanceId: key, Enabled: false, Locked: false, Daemon: false, AutoRestart: false
    };
  }

  static async patch(instanceId, data) {
    const run = await SyRun.get(instanceId);
    if (!run._id) return run;
    try { await SyRuns.Model.update(run._id, data); } catch (_) { return run; }
    return { ...run, ...data };
  }

  /**
   * Take (or renew) the lease. Write → read back → verify, so two
   * racing sessions can never both believe they own it.
   */
  static async acquire(instanceId, force = false) {
    const key = String(instanceId);
    const now = Date.now();
    const held = SyRun._held.get(key);
    if (!force && held && held - now > SyRun.LEASE_MS / 2) return true;

    const run = await SyRun.get(key);
    if (!run._id) return true;
    const until = Number(run.LeaseUntil) || 0;
    if (!force && run.Owner && run.Owner !== SyRun.owner && until > now) {
      // A lease whose owner process no longer exists is stale: after a
      // Ctrl+C + relaunch the previous owner's lease used to block the new
      // session for up to LEASE_MS, so the widget showed "driven by another
      // session" instead of re-attaching to the still-running process.
      // Take it over immediately when the recorded owner pid is gone.
      const ownerPid = parseInt(String(run.Owner).split('-')[0], 10);
      let ownerAlive = false;
      if (ownerPid > 0 && ownerPid !== process.pid) {
        try { process.kill(ownerPid, 0); ownerAlive = true; } catch (_) { ownerAlive = false; }
      }
      if (ownerAlive) return false;
    }

    const next = now + SyRun.LEASE_MS;
    try {
      await SyRuns.Model.update(run._id, { Owner: SyRun.owner, LeaseUntil: String(next) });
      const check = await SyRuns.Model.findById(run._id);
      if (!check || check.Owner !== SyRun.owner) { SyRun._held.delete(key); return false; }
    } catch (_) { return false; }
    SyRun._held.set(key, next);
    return true;
  }

  /** FullBG disk record key (same derivation FullBG uses for its unique id). */
  static recordKey(funcName, widgetName) {
    const safe = String(widgetName).replace(/[^a-zA-Z0-9_\-]/g, '_');
    return createHash('sha1').update(`${funcName}::${safe}`).digest('hex').slice(0, 16);
  }

  /** Read the FullBG record of an instance (null when absent / corrupt). */
  static record(funcName, instance) {
    try {
      const file = path.join(os.homedir(), '.syapp', 'fullbg', `${SyRun.recordKey(funcName, SyLink.nameFor(instance))}.json`);
      if (!fs.existsSync(file)) return null;
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      return (j && typeof j === 'object' && j.pid) ? j : null;
    } catch (_) { return null; }
  }

  /**
   * True when the FullBG record of this instance still points at a LIVE
   * process. Used to re-adopt a process that survived the app exit instead
   * of offering "Start" (which would kill it and spawn a new one).
   */
  static liveRecord(funcName, instance) {
    const rec = SyRun.record(funcName, instance);
    if (!rec) return false;
    try { process.kill(rec.pid, 0); return true; } catch (_) {}
    try {
      const p = SyLink._registry().find(x => (rec.id && x.id === rec.id) || x.pid === rec.pid);
      if (p && SyLink.alive(p.id)) return true;
    } catch (_) {}
    return false;
  }

  /** Remove the FullBG record + respawn gate so the next start is clean. */
  static purgeFiles(funcName, instance) {
    const dir = path.join(os.homedir(), '.syapp', 'fullbg');
    const key = SyRun.recordKey(funcName, SyLink.nameFor(instance));
    for (const f of [`${key}.json`, `${key}.respawn.lock`]) {
      try { fs.unlinkSync(path.join(dir, f)); } catch (_) { /* ignore */ }
    }
  }

  /** Forget an instance completely (used on delete). */
  static async purge(funcName, instanceId) {
    SyRun.purgeFiles(funcName, { _id: instanceId });
    SyRun._held.delete(String(instanceId));
    try {
      const docs = await SyRuns.Model.find({ InstanceId: String(instanceId) });
      for (const d of docs || []) await SyRuns.Model.delete(d._id);
    } catch (_) { /* ignore */ }
  }
}

// ================================================================
// SyLink — ACID process-link manager
// ================================================================
// Every SyInstance-linked SyPM process is named "sy-<instance._id>".
// That deterministic name is the ACID key: the process can always be
// located and killed by name, regardless of what ProcessId says.
//
// Invariants enforced continuously:
//   I1. No orphan process: every live "sy-<id>" process MUST have a
//       matching SyInstance. Violations are killed immediately.
//   I2. No dead reference: every instance.ProcessId MUST be live.
//       Dead refs are cleared; live processes under the expected name
//       are adopted (repairs drift after external restarts).
//   I3. Kill before delete: any instance deletion kills its linked
//       process(es) BEFORE the DB row is removed.
//
// Two enforcement layers:
//   • reconcile() — full DB↔SyPM reconciliation (kills orphans,
//                   clears dead refs, adopts live processes).
//   • reaper()    — prunes dead entries from the SyPM registry
//                   itself, so --list never shows zombie rows.
// ================================================================
class SyLink {
  static PREFIX = 'sy-';

  /** Deterministic SyPM process name for an instance. */
  static nameFor(instance) {
    if (!instance || instance._id === undefined || instance._id === null) return null;
    return `${SyLink.PREFIX}${instance._id}`;
  }

  /** Instance id encoded in a sy-<id> process name, or null. */
  static ownerOf(procName) {
    if (typeof procName !== 'string') return null;
    // FullBG names its process "syapp-bg-<port>-fullbg-<widget>" and the
    // widget is "sy-<id>"; plain "sy-<id>" names are still recognised.
    const m = /(?:^|-fullbg-)sy-(.+)$/.exec(procName);
    return m ? m[1] : null;
  }

  /** Safe registry read — never throws. */
  static _registry() {
    try { return SyPM._loadRegistry() || []; } catch (_) { return []; }
  }

  /** Safe aliveness check — never throws. */
  static alive(processId) {
    if (!processId) return false;
    try { return SyPM.isAlive(processId); } catch (_) { return false; }
  }

  /** Safe kill — never throws. */
  static kill(processId) {
    if (!processId) return false;
    try { SyPM.kill(processId); return true; } catch (_) { return false; }
  }

  /**
   * Kill every SyPM process linked to an instance, using BOTH the
   * recorded ProcessId AND the deterministic name. Belt-and-braces:
   * a stale ProcessId can never leave an orphan behind.
   * @returns {number} number of process ids killed
   */
  static killForInstance(instance) {
    if (!instance) return 0;
    const killed = new Set();

    // 1) Tracked ProcessId
    if (instance.ProcessId && SyLink.alive(instance.ProcessId)) {
      if (SyLink.kill(instance.ProcessId)) killed.add(instance.ProcessId);
    }

    // 2) Deterministic name (catches drift, duplicates, stale refs)
    const expected = SyLink.nameFor(instance);
    if (expected) {
      for (const p of SyLink._registry()) {
        if (SyLink.ownerOf(p.name) !== String(instance._id)) continue;
        if (SyLink.alive(p.id) && SyLink.kill(p.id)) killed.add(p.id);
      }
    }

    return killed.size;
  }

  /**
   * Kill every SyPM process whose sy-<id> owner is in `ids`.
   * Used after deletion as a final backstop.
   * @returns {number} number of process ids killed
   */
  static killForIds(ids) {
    const wanted = new Set(Array.from(ids, String));
    const killed = new Set();
    for (const p of SyLink._registry()) {
      const owner = SyLink.ownerOf(p.name);
      if (owner === null || !wanted.has(owner)) continue;
      if (SyLink.alive(p.id) && SyLink.kill(p.id)) killed.add(p.id);
    }
    return killed.size;
  }

  /**
   * Prune dead entries from the SyPM registry itself.
   * @returns {number} number of dead entries pruned
   */
  static reaper() {
    let deadBefore = 0;
    try {
      const before = SyLink._registry();
      deadBefore = before.filter(p => !SyLink.alive(p.id)).length;
      if (deadBefore === 0) return 0;
      SyPM.cleanup();
    } catch (_) { /* ignore */ }
    return deadBefore;
  }

  /**
   * Full DB↔SyPM reconciliation. MUST be awaited.
   * @param {Array} allInstances — current DB snapshot
   * @returns {{killedOrphans:number, clearedRefs:number, adoptedRefs:number, repairedRefs:number, reaped:number}}
   */
  static async reconcile(allInstances) {
    const stats = { killedOrphans: 0, clearedRefs: 0, adoptedRefs: 0, repairedRefs: 0, reaped: 0 };
    const validIds = new Set(allInstances.map(i => String(i._id)));

    const liveByName = new Map();
    for (const p of SyLink._registry()) {
      const owner = SyLink.ownerOf(p.name);
      if (owner === null) continue;

      // I1: orphan — owner instance no longer exists → kill now
      if (!validIds.has(owner)) {
        if (SyLink.alive(p.id) && SyLink.kill(p.id)) stats.killedOrphans++;
        continue;
      }

      if (!liveByName.has(owner) && SyLink.alive(p.id)) {
        liveByName.set(owner, p);
      } else if (liveByName.has(owner)) {
        // Duplicate name for the same owner → kill the extra
        if (SyLink.alive(p.id) && SyLink.kill(p.id)) stats.killedOrphans++;
      }
    }

    // I2: reconcile each instance's ProcessId
    for (const inst of allInstances) {
      const tracked = inst.ProcessId;
      const trackedAlive = tracked ? SyLink.alive(tracked) : false;
      const expected = liveByName.get(String(inst._id));

      if (tracked && !trackedAlive) {
        if (expected) {
          try {
            await SyInstances.Model.update(inst._id, {
              ProcessId: expected.id, Running: true, Status: 'Online'
            });
            stats.adoptedRefs++;
          } catch (_) { /* ignore */ }
        } else {
          try {
            await SyInstances.Model.update(inst._id, {
              ProcessId: null, Running: false, Status: 'Offline'
            });
            stats.clearedRefs++;
          } catch (_) { /* ignore */ }
        }
        continue;
      }

      if (!tracked && expected) {
        try {
          await SyInstances.Model.update(inst._id, {
            ProcessId: expected.id, Running: true, Status: 'Online'
          });
          stats.adoptedRefs++;
        } catch (_) { /* ignore */ }
      }

      if (tracked && trackedAlive && expected && tracked !== expected.id) {
        try {
          await SyInstances.Model.update(inst._id, { ProcessId: expected.id });
          stats.repairedRefs++;
        } catch (_) { /* ignore */ }
      }
    }

    stats.reaped = SyLink.reaper();
    return stats;
  }
}

// ================================================================
// CI runner — written to disk as a standalone .cjs (never runs here).
// Lives inside the background process: runs the steps, polls
// "git pull", and on a new HEAD does: down → hook flow → up.
// ================================================================
function syCiRunner() {
  const fs = require('fs');
  const { spawn, execFile, execFileSync } = require('child_process');
  const cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  let child = null;
  let started = '';
  let run = 0;
  let lastNote = '';
  // A hook is never killed by time. This only logs a warning; a new commit
  // is what replaces a hook that never exits.
  const HOOK_WARN = 10 * 60 * 1000;
  let deploying = null;

  // Persistent history of every flow execution (date and time, runner pid).
  const record = (msg) => {
    try {
      fs.appendFileSync(cfg.runLog, new Date().toLocaleString('sv-SE') + ' [' + cfg.id + '] CI pid=' + process.pid + ' ' + hide(msg) + '\n', { mode: 0o600 });
    } catch (e) {}
  };

  // Only ONE runner per instance: a leftover one (still alive after a
  // restart) would run the same flow a second time.
  const isRunner = (pid) => {
    try {
      const cmd = execFileSync('ps', ['-ww', '-o', 'args=', '-p', String(pid)], { encoding: 'utf8' });
      return cmd.includes(process.argv[2]);
    } catch (e) {
      try { return fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').includes(process.argv[2]); } catch (err) { return false; }
    }
  };
  const takeOver = async () => {
    let old = 0;
    try { old = Number(fs.readFileSync(cfg.lock, 'utf8')) || 0; } catch (e) {}
    fs.writeFileSync(cfg.lock, String(process.pid));
    if (!old || old === process.pid || !isRunner(old)) return;
    record('stopping the previous runner pid=' + old);
    try { process.kill(old, 'SIGTERM'); } catch (e) {}
    for (let i = 0; i < 50 && isRunner(old); i++) await new Promise((r) => setTimeout(r, 100));
    if (isRunner(old)) signal(tree(old), 'SIGKILL');
  };
  const owns = () => {
    try { return Number(fs.readFileSync(cfg.lock, 'utf8')) === process.pid; } catch (e) { return true; }
  };

  // Never leak the token into the status file or the console.
  const hide = (text) => {
    let s = String(text || '');
    if (cfg.token) s = s.split(cfg.token).join('***');
    return s.replace(/x-access-token:[^@\s]*@/g, 'x-access-token:***@');
  };

  // level: 'ok' (green) or 'error' (red). The file is refreshed on every check.
  const note = (level, msg) => {
    const safe = hide(msg);
    try { fs.writeFileSync(cfg.status, JSON.stringify({ level: level, msg: safe, at: Date.now() })); } catch (e) {}
    if (safe === lastNote) return;
    lastNote = safe;
    console.log('[CI] ' + safe);
  };

  const env = Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' });
  if (!env.GIT_SSH_COMMAND) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes';
  const git = (args) => new Promise((resolve) => {
    execFile('git', ['-C', cfg.repo].concat(args), { env: env, timeout: 60000 }, (err, out, errOut) => {
      resolve({ ok: !err, out: String(out).trim(), err: String(errOut || (err && err.message) || '').trim() });
    });
  });

  // Private repos: put the token on origin so `git pull` can authenticate.
  const applyToken = () => {
    if (!cfg.token) return;
    try {
      const origin = execFileSync('git', ['-C', cfg.repo, 'remote', 'get-url', 'origin'], {
        encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore']
      }).trim();
      const m = /^(?:(?:https?|ssh):\/\/(?:[^@\/]+@)?github\.com\/|git@github\.com:)([^\/\s]+)\/([^\/\s]+?)(?:\.git)?\/?$/i.exec(origin);
      if (!m) return;
      const next = 'https://x-access-token:' + cfg.token + '@github.com/' + m[1] + '/' + m[2] + '.git';
      if (next !== origin) {
        execFileSync('git', ['-C', cfg.repo, 'remote', 'set-url', 'origin', next], { timeout: 3000, stdio: 'ignore' });
      }
    } catch (e) {}
  };

  // Resolve an explicit fetch ref + merge ref, so `git pull` never has to
  // guess between multiple branches (which fails with "Cannot fast-forward
  // to multiple branches"). Respects a manual branch switch on every check.
  const pullRef = async () => {
    const branch = (await git(['symbolic-ref', '--short', '-q', 'HEAD'])).out;
    if (!branch) return null;
    const up = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
    if (up.ok && up.out.includes('/')) {
      const i = up.out.indexOf('/');
      return { remote: up.out.slice(0, i), branch: up.out.slice(i + 1), remoteRef: up.out };
    }
    const remotes = (await git(['remote'])).out.split('\n').filter(Boolean);
    const remote = remotes.includes('origin') ? 'origin' : remotes[0];
    if (!remote) return null;
    return { remote: remote, branch: branch, remoteRef: remote + '/' + branch };
  };

  // Fetch the branch explicitly, then merge --ff-only its remote-tracking
  // ref. Deterministic, never ambiguous, and works with or without @{u}.
  const pull = async (ref) => {
    const f = await git(['fetch', '--prune', ref.remote, ref.branch]);
    if (!f.ok) return f;
    const m = await git(['merge', '--ff-only', ref.remoteRef]);
    // Sy's own clone only: files rewritten by the flow (e.g. package-lock.json)
    // must not block updates. They stay recoverable in "git stash list".
    if (m.ok || !cfg.managed || !/local changes/i.test(m.err)) return m;
    const s = await git(['stash', 'push', '-m', 'sy-ci']);
    if (!s.ok) return s;
    return await git(['merge', '--ff-only', ref.remoteRef]);
  };

  const exec = (step, cwd, timeoutMs) => new Promise((resolve) => {
    const opts = { cwd: cwd, stdio: 'inherit' };
    const proc = step.argv
      ? spawn(process.execPath, step.argv, opts)
      : spawn(step.cmd, Object.assign({ shell: true }, opts));
    child = proc;
    let settled = false;
    let timer = null;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      resolve(code);
    };
    // An optional timeout keeps a hook (or any step) that never exits from
    // stalling the check loop forever.
    if (timeoutMs) {
      timer = setTimeout(() => {
        console.log('[CI] command timed out after ' + Math.round(timeoutMs / 1000) + 's, killing it');
        try { if (proc.pid) signal(tree(proc.pid), 'SIGKILL'); } catch (e) {}
        finish(124);
      }, timeoutMs);
    }
    proc.on('error', (e) => { note('error', e.message); finish(1); });
    proc.on('exit', (code) => finish(code === null ? 1 : code));
  });

  const tree = (pid) => {
    let out = '';
    try { out = execFileSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' }); } catch (e) {}
    return out.split('\n').filter(Boolean).map(Number)
      .reduce((all, kid) => all.concat(tree(kid)), []).concat(pid);
  };
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return false; } };
  const signal = (pids, sig) => pids.forEach((p) => { try { process.kill(p, sig); } catch (e) {} });

  const down = async () => {
    if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
    const pids = tree(child.pid);
    signal(pids, 'SIGTERM');
    for (let i = 0; i < 30 && pids.some(alive); i++) await new Promise((r) => setTimeout(r, 100));
    signal(pids, 'SIGKILL');
  };

  const up = async (reason) => {
    const mine = ++run;
    let code = 0;
    record('flow start (' + reason + ') at ' + started.slice(0, 7));
    for (const step of cfg.steps) {
      if (mine !== run) return;
      code = await exec(step, cfg.cwd);
    }
    if (mine !== run) return;
    record('flow exit code ' + code);
    console.log('[CI] process exited (' + code + ')');
    if (cfg.autoRestart && code !== 0) setTimeout(() => { if (mine === run) up('auto-restart').catch(() => {}); }, 2000);
  };

  // Hook + up run OUTSIDE the check loop, so checking never stops. "mine"
  // cancels this deploy when a newer one takes its place.
  const deploy = async (mine) => {
    for (const cmd of cfg.hook) {
      if (mine !== run) return;
      console.log('[CI] hook: ' + cmd);
      record('hook start: ' + cmd);
      const warn = setTimeout(() => record('hook still running after 10 min (not killed): ' + cmd), HOOK_WARN);
      const code = await exec({ cmd: cmd }, cfg.hookDir);
      clearTimeout(warn);
      if (mine !== run) return;
      record('hook exit code ' + code + ': ' + cmd);
      if (code !== 0) { note('error', 'Hook failed (' + code + '): ' + cmd); break; }
    }
    const after = (await git(['rev-parse', 'HEAD'])).out;
    if (mine !== run) return;
    if (after) started = after;
    deploying = null;
    await up('update');
  };

  const check = async () => {
    // A newer runner replaced this one: stop, never run the flow twice.
    if (!owns()) { run++; await down(); process.exit(0); }
    applyToken();
    const ref = await pullRef();
    const res = ref ? await pull(ref) : { ok: true, err: '' };
    const head = (await git(['rev-parse', 'HEAD'])).out;
    const short = head.slice(0, 7);
    const remoteHead = ref ? (await git(['rev-parse', ref.remoteRef])).out : '';
    // While a hook runs, only a NEW remote commit replaces it (a hook that
    // moves HEAD by itself must not restart the deploy in a loop).
    if (head && head !== started && !(deploying !== null && remoteHead === deploying)) {
      // Snapshot the HEAD we are about to act on before tearing anything down.
      // It is read again after the hooks, because they can move HEAD.
      started = head;
      note('ok', 'Updated to ' + short + ', restarting');
      record('update detected ' + short);
      const mine = ++run;
      deploying = remoteHead;
      await down();
      deploy(mine).catch((e) => { deploying = null; note('error', 'Restart failed: ' + ((e && e.message) || e)); });
    } else if (res.ok) {
      note('ok', '✓ Nothing new · ' + short + (ref ? '' : ' (no pull source, watching local commits)'));
    } else if (/couldn't find remote ref/i.test(res.err) || /no such remote ref/i.test(res.err)) {
      note('ok', '✓ Nothing new · ' + short + ' (branch not on the remote yet)');
    } else {
      const lines = res.err.split('\n');
      note('error', 'Pull failed: ' + (lines.find((l) => /^(fatal|error):/.test(l)) || lines.pop()));
    }
  };

  // The next check is scheduled BEFORE this one runs, so a check that
  // throws — or one that hangs (git, a hook, a child that never dies) —
  // can never stop the loop and leave the status file (and its "checked"
  // time) frozen. A watchdog releases the busy flag if a check overruns,
  // so the loop keeps running even when the previous check never settles.
  const CHECK_TIMEOUT = 15 * 60 * 1000;
  let busy = false;
  let watchdog = null;

  const tick = async () => {
    setTimeout(tick, cfg.interval * 1000);
    if (busy) return;
    busy = true;
    watchdog = setTimeout(() => {
      if (!busy) return;
      busy = false;
      note('error', 'Check timed out — retrying');
    }, CHECK_TIMEOUT);
    if (watchdog.unref) watchdog.unref();
    try { await check(); }
    catch (e) { note('error', 'Check failed: ' + ((e && e.message) || e)); }
    finally {
      busy = false;
      if (watchdog) { clearTimeout(watchdog); watchdog = null; }
    }
  };

  // A closed terminal pipe must not stop the loop.
  process.stdout.on('error', () => {});
  // An unexpected error must never kill the loop either.
  process.on('uncaughtException', (e) => note('error', 'Runner error: ' + ((e && e.message) || e)));
  process.on('unhandledRejection', (e) => note('error', 'Runner error: ' + ((e && e.message) || e)));
  // Ctrl+C reaches the child by itself; the supervisor must survive it.
  process.on('SIGINT', () => {});
  for (const s of ['SIGTERM', 'SIGHUP']) {
    process.on(s, () => { run++; down().then(() => process.exit(0)); });
  }

  applyToken();
  takeOver().catch(() => {}).then(() => git(['rev-parse', 'HEAD'])).then((r) => {
    started = r.out;
    up('runner start').catch((e) => note('error', 'Start failed: ' + ((e && e.message) || e)));
    tick();
  }).catch((e) => {
    note('error', 'Start failed: ' + ((e && e.message) || e));
    tick();
  });
}

// ================================================================
// Clone runner — written to disk and started by SyPM as its own process
// ("syclone-<id>"), fully separated from the init flow. It reports
// through the status file and removes its own script (it holds the URL).
// ================================================================
function syCloneRunner(cfg) {
  const fs = require('fs');
  const { spawnSync } = require('child_process');
  try { fs.unlinkSync(__filename); } catch (e) {}

  const hide = (text) => {
    let s = String(text || '');
    if (cfg.token) s = s.split(cfg.token).join('***');
    return s.replace(/x-access-token:[^@\s]*@/g, 'x-access-token:***@');
  };
  const note = (state, msg) => {
    console.log('[clone] ' + hide(msg));
    fs.writeFileSync(cfg.status + '.tmp', JSON.stringify({ state: state, msg: hide(msg), at: Date.now() }));
    fs.renameSync(cfg.status + '.tmp', cfg.status);
  };

  const env = Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' });
  if (!env.GIT_SSH_COMMAND) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes';
  const git = (args) => {
    const r = spawnSync('git', args, { env: env, encoding: 'utf8', timeout: 600000, maxBuffer: 16 * 1024 * 1024 });
    if (!r.error && r.status === 0) return;
    const lines = String(r.stderr || '').split('\n').filter(Boolean);
    const main = lines.filter((l) => /^(fatal|error|remote):/.test(l)).join(' ');
    throw new Error((r.error && r.error.message) || main || lines.pop() || 'git failed');
  };

  try {
    note('cloning', 'Cloning repository…');
    git(['clone', '--', cfg.url, cfg.dir]);
    if (cfg.token) git(['-C', cfg.dir, 'remote', 'set-url', 'origin', cfg.url]);
    if (cfg.branch) {
      note('cloning', 'Checking out ' + cfg.branch + '…');
      // No trailing '--': the separator disables DWIM, so a branch that
      // only exists as origin/<branch> after clone cannot be resolved and
      // git fails with "fatal: invalid reference: <branch>".
      git(['-C', cfg.dir, 'checkout', cfg.branch]);
    }
    note('ready', 'Cloned.');
  } catch (e) {
    try { fs.rmSync(cfg.dir, { recursive: true, force: true }); } catch (err) {}
    note('error', e.message);
    process.exitCode = 1;
  }
}

// ================================================================
// Repo mode settings (own collection, so SyRuns stays untouched)
// ================================================================
class SyRepos {
  static Model = SyDB.Model('SyRepos', {
    InstanceId: { required: true, type: 'string', indexed: true },
    CI: { required: true, type: 'boolean', default: false },
    Interval: { required: false, type: 'string', default: '5' },
    Hook: { required: false, type: 'string', default: '' }
  });
}

class SyRepo {
  static DIR = path.join(os.homedir(), '.syapp', 'ci');
  static RUNNER = 'sy-ci-runner.cjs';
  static _cache = new Map();
  static _watch = new Set();
  static REPOS = path.join(os.homedir(), '.syapp', 'repos');
  // Kept in a private (0600) file, not in the DB collection.
  static FILE_KEYS = ['Token', 'Flow', 'Branch'];

  static file(instanceId, ext) {
    return path.join(SyRepo.DIR, `${instanceId}.${ext}`);
  }

  static readJSON(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
  }

  static writeJSON(file, data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  static RUNS = path.join(os.homedir(), '.syapp', 'ci', 'runs.log');

  /** One line, with local date and time, in the execution history. */
  static record(instanceId, msg) {
    try {
      fs.mkdirSync(SyRepo.DIR, { recursive: true });
      fs.appendFileSync(SyRepo.RUNS, `${new Date().toLocaleString('sv-SE')} [${instanceId}] ${msg}\n`, { mode: 0o600 });
    } catch (_) { /* logging must never break the app */ }
  }

  /** Last history lines of one instance. */
  static history(instanceId, count = 8) {
    try {
      return fs.readFileSync(SyRepo.RUNS, 'utf8').split('\n')
        .filter(l => l.includes(`[${instanceId}]`)).slice(-count);
    } catch (_) { return []; }
  }

  /** Stop a CI runner that survived the kill of its parent process. */
  static stopRunner(instanceId) {
    const lock = SyRepo.file(instanceId, 'runner.pid');
    try {
      const pid = Number(fs.readFileSync(lock, 'utf8')) || 0;
      const cmd = execFileSync('ps', ['-ww', '-o', 'args=', '-p', String(pid)], {
        encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore']
      });
      // Checked against the spec path, so a recycled pid is never killed.
      if (cmd.includes(SyRepo.file(instanceId, 'json'))) process.kill(pid, 'SIGTERM');
    } catch (_) { /* not running */ }
    try { fs.unlinkSync(lock); } catch (_) { /* ignore */ }
  }

  static log(instanceId, msg) {
    try {
      fs.mkdirSync(SyRepo.DIR, { recursive: true });
      fs.appendFileSync(SyRepo.file(instanceId, 'form.log'), `${new Date().toISOString()} ${msg}\n`, { mode: 0o600 });
    } catch (_) { /* logging must never break the form */ }
  }

  /** Everything that can be checked before touching the current process. */
  static preflight({ url, token, flow, branch }) {
    if (!url) return 'Repo is empty: type it in the Repo field and press Enter.';
    if (SyRepo.lines(flow).length === 0) return 'Init Flow has no command (lines starting with # are ignored).';
    if (branch && /^-|\s/.test(branch)) return 'Invalid branch name.';
    if (token && /[\s@:\/]/.test(token)) return 'The token has invalid characters.';
    let full;
    try { full = SyRepo.authUrl(url, ''); SyRepo.authUrl(url, token); } catch (e) { return e.message; }
    if (!/^(https?|ssh|git|file):\/\//i.test(full) && !/^[^@\s]+@[^:\s]+:/.test(full) && !fs.existsSync(full)) {
      return `"${url}" is not a repository URL or owner/repo.`;
    }
    for (const bin of ['git', 'bash']) {
      try { execFileSync(bin, ['--version'], { timeout: 3000, stdio: 'ignore' }); }
      catch (_) { return `"${bin}" is not installed or not in PATH.`; }
    }
    return null;
  }

  static async get(instanceId) {
    const found = await SyRepos.Model.find({ InstanceId: String(instanceId) });
    const doc = (found && found[0]) || { InstanceId: String(instanceId), CI: false, Interval: '5', Hook: '' };
    return { ...doc, ...(SyRepo.readJSON(SyRepo.file(instanceId, 'repo.json')) || {}) };
  }

  static async save(instanceId, data) {
    const secret = {};
    const rest = {};
    for (const [k, v] of Object.entries(data)) (SyRepo.FILE_KEYS.includes(k) ? secret : rest)[k] = v;
    if (Object.keys(secret).length) {
      const file = SyRepo.file(instanceId, 'repo.json');
      SyRepo.writeJSON(file, { ...(SyRepo.readJSON(file) || {}), ...secret });
    }
    if (!Object.keys(rest).length) return;
    const doc = await SyRepo.get(instanceId);
    if (doc._id) await SyRepos.Model.update(doc._id, rest);
    else await SyRepos.Model.create({ InstanceId: String(instanceId), ...rest });
  }

  // ---------- clone layer ----------
  static cloneDir(instanceId) {
    return path.join(SyRepo.REPOS, String(instanceId), 'repo');
  }

  static scriptPath(instanceId) {
    return SyRepo.file(instanceId, 'init.sh');
  }

  static cloneAlive(instanceId) {
    return SyLink._registry().filter(p => p.name === `syclone-${instanceId}` && SyLink.alive(p.id));
  }

  /** { state: 'none' | 'cloning' | 'ready' | 'error', msg, at } */
  static cloneState(instanceId) {
    const read = () => SyRepo.readJSON(SyRepo.file(instanceId, 'clone.json'))
      || { state: 'none', msg: 'Not cloned yet.' };
    let s = read();
    if (s.state === 'cloning' && Date.now() - s.at > 3000 && SyRepo.cloneAlive(instanceId).length === 0) {
      s = read(); // it may have finished between the two checks
      if (s.state === 'cloning') s = { state: 'error', msg: `Clone process ended unexpectedly (see ~/.sypm/logs/syclone-${instanceId}.log).` };
    }
    if (s.state === 'ready' && !fs.existsSync(path.join(SyRepo.cloneDir(instanceId), '.git'))) {
      return { state: 'none', msg: 'The cloned directory is missing.' };
    }
    return s;
  }

  static stopClone(instanceId) {
    const status = SyRepo.file(instanceId, 'clone.json');
    const cloning = (SyRepo.readJSON(status) || {}).state === 'cloning';
    for (const p of SyRepo.cloneAlive(instanceId)) SyLink.kill(p.id);
    if (!cloning) return;
    try { fs.rmSync(SyRepo.cloneDir(instanceId), { recursive: true, force: true }); } catch (_) { /* ignore */ }
    SyRepo.writeJSON(status, { state: 'error', msg: 'Clone stopped.', at: Date.now() });
  }

  /** Keep ONE backup of the previous clone as repo.old. */
  static backup(instanceId) {
    const dir = SyRepo.cloneDir(instanceId);
    SyRepo._cache.delete(dir);
    if (!fs.existsSync(dir)) return;
    fs.rmSync(`${dir}.old`, { recursive: true, force: true });
    fs.renameSync(dir, `${dir}.old`);
  }

  static retire(instanceId) {
    SyRepo.stopClone(instanceId);
    SyRepo.backup(instanceId);
    try { fs.unlinkSync(SyRepo.file(instanceId, 'clone.json')); } catch (_) { /* ignore */ }
  }

  static github(url) {
    const m = /^(?:(?:https?|ssh):\/\/(?:[^@\/]+@)?github\.com\/|git@github\.com:)([^\/\s]+)\/([^\/\s]+?)(?:\.git)?\/?$/i.exec(String(url).trim());
    return m ? `${m[1]}/${m[2]}` : null;
  }

  static authUrl(url, token) {
    let u = String(url || '').trim();
    if (/^[\w.-]+\/[\w.-]+$/.test(u) && !fs.existsSync(u)) u = `https://github.com/${u.replace(/\.git$/, '')}.git`;
    if (!token) return u;
    const slug = SyRepo.github(u);
    if (!slug) throw new Error('A token needs a github.com repository URL.');
    return `https://x-access-token:${token}@github.com/${slug}.git`;
  }

  /** Set (or remove) the token on the origin of an existing clone. */
  static applyToken(root, token) {
    try {
      const origin = execFileSync('git', ['-C', root, 'remote', 'get-url', 'origin'], {
        encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore']
      }).trim();
      const slug = SyRepo.github(origin);
      if (!slug) return false;
      const next = token ? SyRepo.authUrl(origin, token) : `https://github.com/${slug}.git`;
      execFileSync('git', ['-C', root, 'remote', 'set-url', 'origin', next], { timeout: 3000, stdio: 'ignore' });
      return true;
    } catch (_) { return false; }
  }

  /** Start the background clone. Errors land in the status file. */
  static async startClone(inst) {
    const id = inst._id;
    const status = SyRepo.file(id, 'clone.json');
    try {
      const cfg = await SyRepo.get(id);
      SyRepo.stopClone(id);
      SyRepo.backup(id);
      const url = SyRepo.authUrl(inst.ProcessSource, cfg.Token);
      fs.mkdirSync(path.dirname(SyRepo.cloneDir(id)), { recursive: true, mode: 0o700 });
      SyRepo.writeJSON(status, { state: 'cloning', msg: 'Starting clone…', at: Date.now() });
      const script = SyRepo.file(id, 'clone.cjs');
      try { fs.unlinkSync(script); } catch (_) { /* new file */ }
      const spec = { url, token: cfg.Token || '', branch: cfg.Branch || '', dir: SyRepo.cloneDir(id), status };
      fs.writeFileSync(script, `(${syCloneRunner.toString()})(${JSON.stringify(spec)});\n`, { mode: 0o600 });
      SyPM.run(script, { name: `syclone-${id}` });
    } catch (e) {
      SyRepo.log(id, `clone start failed: ${e.message}`);
      SyRepo.writeJSON(status, { state: 'error', msg: e.message, at: Date.now() });
    }
  }

  /** The init flow as ONE shell script (so cd / export persist), run inside the clone. */
  static writeScript(inst, flow, resolve) {
    const dir = SyRepo.cloneDir(inst._id);
    const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
    const steps = SyRepo.lines(flow);
    const body = ['#!/usr/bin/env bash', `cd ${q(dir)} || exit 1`, '__c=0'];
    steps.forEach((cmd, i) => {
      // Same resolution as the command flow: SyAPP funcs boot through SyAPP.js.
      const r = resolve({ command: cmd }, dir, { cwd: dir });
      body.push(
        `printf '%s\\n' ${q(`[flow ${i + 1}/${steps.length}] ${cmd}`)}`,
        r ? [process.execPath, SYAPP_JS, r.file, ...r.args].map(q).join(' ') : cmd,
        '__c=$?',
        `[ "$__c" -eq 0 ] || echo "[flow step ${i + 1} exited: code $__c]"`
      );
    });
    body.push('echo "[flow complete]"', 'exit $__c');
    fs.mkdirSync(SyRepo.DIR, { recursive: true });
    fs.writeFileSync(SyRepo.scriptPath(inst._id), body.join('\n') + '\n', { mode: 0o700 });
  }

  static async purge(instanceId) {
    try {
      SyRepo.stopClone(instanceId);
      SyRepo.stopRunner(instanceId);
      fs.rmSync(path.join(SyRepo.REPOS, String(instanceId)), { recursive: true, force: true });
      for (const ext of ['repo.json', 'clone.json', 'clone.cjs', 'init.sh', 'form.log']) {
        fs.rmSync(SyRepo.file(instanceId, ext), { force: true });
      }
    } catch (_) { /* ignore */ }
    try {
      const docs = await SyRepos.Model.find({ InstanceId: String(instanceId) });
      for (const d of docs || []) await SyRepos.Model.delete(d._id);
    } catch (_) { /* ignore */ }
    try { fs.unlinkSync(path.join(SyRepo.DIR, `${instanceId}.json`)); } catch (_) { /* ignore */ }
    SyRepo.clearStatus(instanceId);
  }

  static lines(text) {
    return String(text || '').split('\n').map(s => s.trim()).filter(s => s && !s.startsWith('#'));
  }

  /** Directory of the picked file, or where the command / flow runs. */
  static dirFor(inst) {
    if (!inst || !inst.ProcessSource) return null;
    if (inst.ProcessType === 'repo') {
      return SyRepo.cloneState(inst._id).state === 'ready' ? SyRepo.cloneDir(inst._id) : null;
    }
    if (inst.ProcessType === 'file') return path.dirname(path.resolve(inst.ProcessSource));
    if (inst.ProcessType === 'command' || inst.ProcessType === 'flow') return inst.ProcessWorkdir || process.cwd();
    return null;
  }

  /** { root, branch } or null. Cached for 5s (renders are frequent). */
  static detect(dir) {
    if (!dir) return null;
    const hit = SyRepo._cache.get(dir);
    if (hit && Date.now() - hit.at < 5000) return hit.info;
    const git = (...args) => {
      try {
        return execFileSync('git', ['-C', dir, ...args], {
          encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore']
        }).trim();
      } catch (_) { return null; }
    };
    const root = git('rev-parse', '--show-toplevel');
    const info = root ? { root, branch: git('symbolic-ref', '--short', '-q', 'HEAD') } : null;
    SyRepo._cache.set(dir, { at: Date.now(), info });
    return info;
  }

  static statusFile(instanceId) {
    return path.join(SyRepo.DIR, `${instanceId}.status.json`);
  }

  static status(instanceId) {
    try { return JSON.parse(fs.readFileSync(SyRepo.statusFile(instanceId), 'utf8')); }
    catch (_) { return null; }
  }

  static clearStatus(instanceId) {
    try { fs.unlinkSync(SyRepo.statusFile(instanceId)); } catch (_) { /* ignore */ }
  }

  static isRunner(state) {
    const cmd = (state.fallbackOriginal && state.fallbackOriginal.command) || state.command;
    return String(cmd || '').includes(SyRepo.RUNNER);
  }

  /** Write runner + spec and return the command line FullBG must run. */
  static prepare(inst, run, repo, info, resolve) {
    fs.mkdirSync(SyRepo.DIR, { recursive: true });
    const cwd = inst.ProcessType === 'repo'
      ? SyRepo.cloneDir(inst._id)
      : ((inst.ProcessType !== 'file' && inst.ProcessWorkdir) || process.cwd());
    const toStep = (r) => ({ argv: [SYAPP_JS, r.file, ...r.args] });
    let steps;
    if (inst.ProcessType === 'file') {
      const r = resolve({ filePath: inst.ProcessSource }, cwd, { cwd });
      steps = [r ? toStep(r) : { argv: [path.resolve(inst.ProcessSource)] }];
    } else if (inst.ProcessType === 'repo') {
      // The repo init flow is a generated bash script (it cds into the clone).
      steps = [{ cmd: `bash ${JSON.stringify(SyRepo.scriptPath(inst._id))}` }];
    } else {
      const cmds = inst.ProcessType === 'flow'
        ? SyRepo.lines(inst.ProcessSource)
        : [String(inst.ProcessSource).trim()];
      steps = cmds.map((cmd) => {
        const r = resolve({ command: cmd }, cwd, { cwd });
        return r ? toStep(r) : { cmd };
      });
    }
    const write = (file, text) => {
      let old = null;
      try { old = fs.readFileSync(file, 'utf8'); } catch (_) { /* new file */ }
      if (old !== text) fs.writeFileSync(file, text, 'utf8');
    };
    const runner = path.join(SyRepo.DIR, SyRepo.RUNNER);
    const spec = path.join(SyRepo.DIR, `${inst._id}.json`);
    write(runner, `(${syCiRunner.toString()})();\n`);
    write(spec, JSON.stringify({
      repo: info.root,
      cwd,
      hookDir: SyRepo.dirFor(inst),
      steps,
      hook: SyRepo.lines(repo.Hook),
      token: repo.Token || '',
      managed: inst.ProcessType === 'repo',
      interval: Math.max(1, parseInt(repo.Interval, 10) || 5),
      autoRestart: run.AutoRestart === true,
      status: SyRepo.statusFile(inst._id),
      id: String(inst._id),
      lock: SyRepo.file(inst._id, 'runner.pid'),
      runLog: SyRepo.RUNS
    }, null, 2));
    return [process.execPath, runner, spec].map(s => JSON.stringify(s)).join(' ');
  }
}

class Sy extends SyAPP.Func() {
  constructor() {
    super(
      'sy',
      async (props) => {
        const uid = props.session.UniqueID;
        let page = props.page || '';

        let instances = await SyInstances.Model.find();

        // ---------- PERSISTENT STATE HELPERS ----------
        const getManageState = () => {
          const state = this.Storages.Get(uid, 'manage_state');
          return state || {
            action: null,
            confirmDeleteId: null,
            targetInstanceId: null,
            editTargetId: null,
            processView: null,
            // Daemon is pre-selected BEFORE the process is started, so
            // the very first spawn already goes through the init system
            // when the user wants it. Reset to false whenever the user
            // leaves the process view.
            pendingDaemon: false
          };
        };

        const setManageState = (updates) => {
          const current = getManageState();
          const newState = { ...current, ...updates };
          this.Storages.Set(uid, 'manage_state', newState);
          return newState;
        };

        const getBulkState = () => {
          const state = this.Storages.Get(uid, 'bulk_state');
          return state || { selectedIds: [] };
        };

        const setBulkState = (updates) => {
          const current = getBulkState();
          const newState = { ...current, ...updates };
          this.Storages.Set(uid, 'bulk_state', newState);
          return newState;
        };

        // ---------- PROCESS LINK (SyLink / SyPM) ----------
        const getProcessInfo = (processId) => {
          if (!processId) return null;
          try {
            return SyLink._registry().find(p => p.id === processId) || null;
          } catch (e) {
            return null;
          }
        };

        const getProcessAlive = (processId) => SyLink.alive(processId);

        const getProcessStatusLabel = (instance) => {
          if (!instance || !instance.ProcessType) return '';
          return isRunLive(instance) ? '  ' + this.TextColor.green('● Online') : '';
        };

        // ---------- RUN LAYER (SyRun → FullBG) ----------
        // The process is never spawned directly: FullBG brings it up and
        // keeps it alive, SyRun (SyDB) decides if/who may drive it.
        const embKeyOf = (inst) => `emb_${SyLink.nameFor(inst)}`;

        const isRunLive = (inst) => {
          const owner = String(inst._id);
          return SyLink._registry().some(p => SyLink.ownerOf(p.name) === owner && SyLink.alive(p.id));
        };

        const wrapCd = (dir, cmd) => (dir ? `cd ${JSON.stringify(dir)} && ${cmd}` : cmd);
        const flowSteps = (text) => String(text || '').split('\n').map(s => s.trim()).filter(s => s && !s.startsWith('#'));
        const effectiveSource = (inst) => {
          if (inst.ProcessType === 'repo') return `bash ${JSON.stringify(SyRepo.scriptPath(inst._id))}`;
          if (inst.ProcessType === 'command') return wrapCd(inst.ProcessWorkdir, String(inst.ProcessSource || '').trim());
          if (inst.ProcessType === 'flow') return flowSteps(inst.ProcessSource).map(s => wrapCd(inst.ProcessWorkdir, s)).join('\n');
          return inst.ProcessSource || '';
        };

        // Kill the process and clear its FullBG traces (widget state is kept).
        const haltRun = (inst) => {
          SyLink.killForInstance(inst);
          SyRepo.stopRunner(inst._id);
          SyRun.purgeFiles(this.Name, inst);
          const st = this.Storages.Get(uid, embKeyOf(inst));
          if (st && typeof st === 'object') {
            // Command based widgets are rebuilt from the DB, so a restart
            // never reuses the old ReadLine wrapper.
            if (['command', 'flow', 'repo'].includes(inst.ProcessType) || SyRepo.isRunner(st)) {
              this.Storages.Delete(uid, embKeyOf(inst));
              return;
            }
            st.bgProcess = null;
            this.Storages.Set(uid, embKeyOf(inst), st);
          }
        };

        // Kill + forget everything, including the widget state.
        const resetRun = async (inst) => {
          SyRepo.stopClone(inst._id);
          haltRun(inst);
          this.Storages.Delete(uid, embKeyOf(inst));
        };

        const linkSource = async (inst, type, source, workdir) => {
          const ms = getManageState();
          await resetRun(inst);
          // A new source never inherits CI: it must be turned on again.
          await SyRepo.save(inst._id, { CI: false });
          await SyInstances.Model.update(inst._id, {
            ProcessId: null, ProcessType: type, ProcessSource: source,
            ProcessWorkdir: workdir || null, Running: true, Status: 'Online'
          });
          await SyRun.patch(inst._id, { Enabled: true, Daemon: !!ms.pendingDaemon, AutoRestart: !!ms.pendingAuto });
          setManageState({ processView: 'menu', pendingDaemon: false, pendingAuto: false, pendingWorkdir: false });
        };

        // Daemon / auto-restart change: the process is rebuilt with the new flag.
        const setRunFlag = async (inst, field, stateKey, value) => {
          await SyRun.patch(inst._id, { [field]: value, Enabled: true });
          haltRun(inst);
          const st = this.Storages.Get(uid, embKeyOf(inst));
          if (st && typeof st === 'object') {
            st[stateKey] = value;
            this.Storages.Set(uid, embKeyOf(inst), st);
          }
        };

        // Instance source → FullBG config. File/code travel in the config;
        // command / flow are seeded into the widget state.
        const widgetConfig = (inst, run, ciCommand) => {
          const name = SyLink.nameFor(inst);
          const cfg = {
            name,
            daemon: run.Daemon === true,
            autoRestart: run.AutoRestart === true,
            dropdown: { up_buttontext: '◈ Process', down_buttontext: 'Hide process', up_emoji: '▶', down_emoji: '▼' }
          };
          if (!ciCommand && inst.ProcessType === 'file') cfg.filePath = inst.ProcessSource;
          else if (!ciCommand && inst.ProcessType === 'code') cfg.code = inst.ProcessSource;
          else if (!this.Storages.Has(uid, `emb_${name}`)) {
            const isFlow = !ciCommand && inst.ProcessType === 'flow';
            const eff = ciCommand || effectiveSource(inst);
            this.Storages.Set(uid, `emb_${name}`, {
              source: 'command', filePath: null, code: null, saveMode: 'inline', error: null,
              pickMode: false, editPanel: false, morePanel: false, setupPanel: false,
              fallbackReadline: false, fallbackOriginal: null,
              command: isFlow ? null : eff, commandFlow: isFlow ? eff.split('\n') : null,
              args: [], dropdown: { ...cfg.dropdown }, pathMode: 'global', runMode: 'bg',
              outputEnabled: true, autoApplyArgToDropdown: false, bgProcess: null,
              serverMode: false, fullBackground: false,
              daemon: cfg.daemon, autoRestart: cfg.autoRestart
            });
          }
          return cfg;
        };

        // Changes made inside the FullBG widget are written back to the DB.
        const syncFromWidget = async (inst) => {
          const key = embKeyOf(inst);
          const st = this.Storages.Get(uid, key);
          if (!st || typeof st !== 'object') return null;

          if (st.source === 'none' && st.saveMode === null) {
            // Cleared inside the widget → unlink the instance.
            await SyInstances.Model.update(inst._id, {
              ProcessId: null, ProcessType: null, ProcessSource: null, ProcessWorkdir: null,
              Running: false, Status: 'Offline'
            });
            await SyRun.patch(inst._id, { Enabled: false, Locked: false });
            SyRun.purgeFiles(this.Name, inst);
            this.Storages.Delete(uid, key);
            return 'cleared';
          }

          // The repo init script is generated; it never replaces the repo URL.
          if (inst.ProcessType === 'repo') return null;

          let type = null;
          let source = null;
          // The CI supervisor command is not the user's source.
          if (SyRepo.isRunner(st)) return null;

          const o = st.fallbackReadline ? st.fallbackOriginal : null;
          if (o) {
            if (o.kind === 'file') { type = 'file'; source = o.filePath; }
            else if (o.kind === 'command') { type = 'command'; source = o.command; }
            else if (o.kind === 'commandflow') { type = 'flow'; source = (o.commands || []).join('\n'); }
            else if (o.kind === 'code') { type = 'code'; source = o.code; }
          } else if (st.source === 'command') {
            if (Array.isArray(st.commandFlow) && st.commandFlow.length > 0) { type = 'flow'; source = st.commandFlow.join('\n'); }
            else if (st.command) { type = 'command'; source = st.command; }
          } else if (st.source === 'file' && st.filePath) { type = 'file'; source = st.filePath; }
          else if (st.source === 'code' && st.code) { type = 'code'; source = st.code; }

          if (!type || !source) return null;
          if (type === inst.ProcessType && source === effectiveSource(inst)) return null;

          await SyInstances.Model.update(inst._id, { ProcessType: type, ProcessSource: source, ProcessWorkdir: null });
          inst.ProcessType = type;
          inst.ProcessSource = source;
          inst.ProcessWorkdir = null;
          return 'changed';
        };

        // Locked-mode "Enter": streams the live background process (works for
        // SyAPP funcs and for the readline fallback alike).
        const enterRun = async (inst) => {
          const syapp = this._syappInstance;
          const st = this.Storages.Get(uid, embKeyOf(inst));
          const bg = st && st.bgProcess;
          if (!syapp || !bg || !bg.port) {
            this.Storages.Set(uid, 'run_notice', 'Process is still starting — try again in a moment.');
            setImmediate(() => { try { syapp.LoadScreen(this.Name, { props: { page: 'manage' } }).catch(() => {}); } catch (_) {} });
            return;
          }
          const session = syapp.Sessions.get(syapp.MainSessionID);
          if (session) session.InAction = true;
          let problem = null;
          try {
            await syapp._verifyRemote(bg.port, 'localhost');
            const streamError = await syapp._runRemoteSession(bg.port, 'localhost');
            if (streamError) problem = streamError.message || String(streamError);
          } catch (e) {
            problem = (e && e.message) || String(e);
          } finally {
            setImmediate(() => {
              try { process.stdout.write('\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?25h\x1b[0m'); } catch (_) {}
              try { if (process.stdin.isRaw) process.stdin.setRawMode(false); } catch (_) {}
              try { process.stdin.pause(); } catch (_) {}
              try {
                if (syapp.HUD) {
                  syapp.HUD.isInMenu = false;
                  syapp.HUD.currentMenuState = null;
                  syapp.HUD.isMouseEnabled = false;
                  syapp.HUD.wheelAccumulator = 0;
                }
              } catch (_) {}
              try { if (session) session.InAction = false; } catch (_) {}
              if (problem) this.Storages.Set(uid, 'run_notice', problem);
              try { syapp.LoadScreen(this.Name, { props: { page: 'manage' } }).catch(() => {}); } catch (_) {}
            });
          }
        };

        // Gate + drive FullBG for one instance. Returns
        // 'off' | 'foreign' | 'up' | 'changed' | 'cleared'.
        // Redraw once the background clone ends, so the init flow starts.
        // While "Enter" / "Enter Func" streams a process, the terminal belongs
        // to that stream: redrawing this app would pile screens on top of it.
        const trackStream = (syapp) => {
          if (!syapp || syapp._syStreamTracked || typeof syapp._runRemoteSession !== 'function') return;
          syapp._syStreamTracked = true;
          const original = syapp._runRemoteSession;
          syapp._runRemoteSession = async (...args) => {
            syapp._syStreaming = (syapp._syStreaming || 0) + 1;
            try { return await original(...args); }
            finally { syapp._syStreaming--; }
          };
        };
        trackStream(this._syappInstance);

        const watchClone = (instanceId) => {
          const syapp = this._syappInstance;
          if (!syapp || SyRepo._watch.has(instanceId)) return;
          SyRepo._watch.add(instanceId);
          const timer = setInterval(() => {
            if (SyRepo.cloneState(instanceId).state === 'cloning') return;
            const session = syapp.Sessions.get(syapp.MainSessionID);
            if (syapp._syStreaming || (session && (session.InAction || (syapp.HUD && syapp.HUD.isEditing)))) return;
            clearInterval(timer);
            SyRepo._watch.delete(instanceId);
            if (session && session.ActualPath === this.Name && session.ActualProps && session.ActualProps.page === 'manage') {
              syapp.LoadScreen(this.Name, { props: { page: 'manage' }, resetSelection: false }).catch(() => {});
            }
          }, 700);
          if (timer.unref) timer.unref();
        };

        // Redraw the process view whenever the CI status file changes, so
        // the "checked" time keeps updating while the view stays open.
        const watchCi = (instanceId) => {
          const syapp = this._syappInstance;
          const key = `ci_${instanceId}`;
          if (!syapp || SyRepo._watch.has(key)) return;
          SyRepo._watch.add(key);
          let last = (SyRepo.status(instanceId) || {}).at || 0;
          const timer = setInterval(() => {
            const session = syapp.Sessions.get(syapp.MainSessionID);
            const here = session && session.ActualPath === this.Name
              && (!session.ActualProps || session.ActualProps.page === 'manage');
            if (!here) {
              clearInterval(timer);
              SyRepo._watch.delete(key);
              return;
            }
            const at = (SyRepo.status(instanceId) || {}).at || 0;
            if (at === last) return;
            if (syapp._syStreaming || session.InAction || (syapp.HUD && syapp.HUD.isEditing)) return;
            last = at;
            syapp.LoadScreen(this.Name, { props: { page: 'manage' }, resetSelection: false }).catch(() => {});
          }, 1000);
          if (timer.unref) timer.unref();
        };

        const renderRunWidget = async (inst, run) => {
          if (inst.ProcessType === 'repo' && SyRepo.cloneState(inst._id).state !== 'ready') return 'clone';
          if (run.Enabled !== true) {
            // A FullBG record that is still alive means the process survived
            // the last exit. Adopt it (re-enable the run) instead of showing
            // "Start", which would kill the live process and spawn a new one.
            if (SyRun.liveRecord(this.Name, inst)) {
              await SyRun.patch(inst._id, { Enabled: true });
              run = { ...run, Enabled: true };
            } else {
              return 'off';
            }
          }
          if (!(await SyRun.acquire(inst._id))) return 'foreign';

          const build = this.Builds.get(uid);
          const mark = build.Buttons.length;
          const repo = await SyRepo.get(inst._id);
          if (inst.ProcessType === 'repo') {
            SyRepo.writeScript(inst, repo.Flow, (s, dir, c) => this._rlResolveFunc(s, dir, c));
          }
          const git = repo.CI === true ? SyRepo.detect(SyRepo.dirFor(inst)) : null;
          const ciCommand = git
            ? SyRepo.prepare(inst, run, repo, git, (s, dir, c) => this._rlResolveFunc(s, dir, c))
            : null;
          await this.FullBG(uid, widgetConfig(inst, run, ciCommand));
          // History: one line per NEW background process.
          const bg = (this.Storages.Get(uid, embKeyOf(inst)) || {}).bgProcess;
          if (bg && bg.pid) {
            const mark2 = `process started pid=${bg.pid}`;
            if (!SyRepo.history(inst._id, 200).some(l => l.endsWith(`${mark2} (${git ? 'CI' : 'normal'})`))) {
              SyRepo.record(inst._id, `${mark2} (${git ? 'CI' : 'normal'})`);
            }
          }
          // Locked UI: FullBG keeps the process alive, but its own controls
          // are hidden — only the Enter button of the lock row remains.
          if (run.Locked === true) build.Buttons.splice(mark);

          const synced = await syncFromWidget(inst);
          // Source edited inside the widget: rebuild so CI wraps the new one.
          if (synced === 'changed' && repo.CI === true) await resetRun(inst);
          return synced || 'up';
        };

        const stopLinkedProcess = (instance) => SyLink.killForInstance(instance) > 0;

        // ---------- CONTINUOUS ACID REAPER ----------
        // Runs at most once per ACID_SWEEP_MS per session, on every
        // render tick. Full DB↔SyPM reconciliation + registry pruning.
        const ACID_SWEEP_MS = 1500;
        const _lastSweep = Number(this.Storages.Get(uid, 'acid_last_sweep') || 0);
        if (Date.now() - _lastSweep > ACID_SWEEP_MS) {
          this.Storages.Set(uid, 'acid_last_sweep', Date.now());
          try {
            const stats = await SyLink.reconcile(instances);
            if (stats.killedOrphans || stats.clearedRefs || stats.adoptedRefs || stats.repairedRefs) {
              instances = await SyInstances.Model.find();
            }
          } catch (e) {
            console.error('[SyLink reaper]', e && e.message);
          }
        }

        // ---------- HELPER: Get all descendants of an instance ----------
        const getAllDescendants = (instanceId, allInstances) => {
          const descendants = [];
          const collectDescendants = (id) => {
            for (const inst of allInstances) {
              if (inst.OwnerID === id) {
                descendants.push(inst._id);
                collectDescendants(inst._id);
              }
            }
          };
          collectDescendants(instanceId);
          return descendants;
        };

        // ---------- HELPER: Delete instance and all descendants ----------
        // ACID order: kill → grace → DB delete → final sweep.
        const deleteInstanceAndDescendants = async (instanceId, allInstances) => {
          const descendants = getAllDescendants(instanceId, allInstances);
          const idsToDelete = [instanceId, ...descendants];

          let killedTotal = 0;
          for (const id of idsToDelete) {
            const inst = allInstances.find(i => String(i._id) === String(id));
            if (inst) killedTotal += SyLink.killForInstance(inst);
          }

          if (killedTotal > 0) {
            await new Promise(r => setTimeout(r, 250));
          }

          for (const pid of idsToDelete) {
            await SyRun.purge(this.Name, pid);
            await SyRepo.purge(pid);
            this.Storages.Delete(uid, `emb_${SyLink.nameFor({ _id: pid })}`);
          }

          for (const descId of descendants) {
            await SyInstances.Model.delete(descId);
          }
          await SyInstances.Model.delete(instanceId);

          const leftover = SyLink.killForIds(idsToDelete);
          if (killedTotal + leftover > 0) {
            console.log(`[Sy ACID] Deleted instance ${instanceId}: killed ${killedTotal + leftover} linked process(es)`);
          }
        };

        // ---------- SYNC TARGET INSTANCE ID WITH PROPS (for manage page) ----------
        // When entering manage page with a specific target, store it persistently.
        if (page === 'manage' && props.target_instance) {
          const currentState = getManageState();
          if (currentState.targetInstanceId !== props.target_instance) {
            setManageState({ targetInstanceId: props.target_instance });
          }
        }

        // ---------- CREATE NEW INSTANCE ----------
        if (props.new_instance) {
          await SyInstances.Model.create({
            Name: 'Draft',
            Main: props.parent_id ? false : true,
            OwnerID: props.parent_id || null,
            Type: props.parent_id ? 'child' : 'app',
            Running: true,
            Status: 'Online'
          });
        }

        // ---------- DELETE INSTANCE (DIRECT - AFTER CONFIRMATION) ----------
        if (props.do_delete) {
          await deleteInstanceAndDescendants(props.do_delete, instances);

          // Reset manage state completely and return to main page
          setManageState({
            action: null,
            confirmDeleteId: null,
            targetInstanceId: null,
            editTargetId: null
          });
          setBulkState({ selectedIds: [] });

          // Force navigation back to main page
          this.SetPage(uid, '');
          page = '';

          // Re-fetch instances so the main page reflects the deletion immediately
          instances = await SyInstances.Model.find();
        }

        // ---------- BULK DELETE INSTANCES ----------
        if (props.bulk_delete) {
          const bulkState = getBulkState();
          const selectedIds = [...bulkState.selectedIds];

          for (const id of selectedIds) {
            await deleteInstanceAndDescendants(id, instances);
          }

          // Reset bulk and manage state
          setBulkState({ selectedIds: [] });
          setManageState({
            action: null,
            confirmDeleteId: null,
            targetInstanceId: null,
            editTargetId: null
          });

          // Force navigation back to main page
          this.SetPage(uid, '');
        }

        // ---------- DIRECT EDIT NAME (FROM MANAGE BUTTON) ----------
        if (props.edit_name) {
          if (props.inputValue) {
            await SyInstances.Model.update(props.edit_name, { Name: props.inputValue.trim() });
            setManageState({ action: null, confirmDeleteId: null, targetInstanceId: null, editTargetId: null });
            this.SetPage(uid, '');
            page = '';

            // Re-fetch instances so the main page reflects the new name immediately
            instances = await SyInstances.Model.find();
          } else {
            this.WaitInput(uid, { question: 'New name:', props: { edit_name: props.edit_name, page: 'manage', target_instance: props.target_instance } });
          }
        }

        // ---------- BULK EDIT NAME ----------
        if (props.bulk_edit_name) {
          if (props.inputValue) {
            const bulkState = getBulkState();
            const selectedIds = [...bulkState.selectedIds];

            if (selectedIds.length === 1) {
              // If only one selected, use exact name
              await SyInstances.Model.update(selectedIds[0], { Name: props.inputValue.trim() });
            } else {
              // If multiple selected, add suffix
              for (let i = 0; i < selectedIds.length; i++) {
                const id = selectedIds[i];
                await SyInstances.Model.update(id, { Name: `${props.inputValue.trim()}_${i + 1}` });
              }
            }

            setBulkState({ selectedIds: [] });
            setManageState({ action: null, confirmDeleteId: null, targetInstanceId: null, editTargetId: null });
            this.SetPage(uid, '');
          } else {
            this.WaitInput(uid, { question: 'New base name for selected:', props: { bulk_edit_name: true, page: 'manage', target_instance: props.target_instance } });
          }
        }

        // ---------- MANAGE ACTION HANDLERS ----------
        if (props.manage_action === 'edit') {
          // Direct edit - immediately ask for new name for the target instance
          const targetId = props.target_instance || getManageState().targetInstanceId;
          if (targetId) {
            this.WaitInput(uid, {
              question: 'New name:',
              props: { edit_name: targetId, page: 'manage', target_instance: targetId }
            });
          }
        }

        if (props.manage_action === 'delete') {
          // Direct delete - immediately show confirmation for the target instance
          const targetId = props.target_instance || getManageState().targetInstanceId;
          if (targetId) {
            setManageState({
              action: 'delete',
              confirmDeleteId: targetId,
              targetInstanceId: null,
              editTargetId: null
            });
          }
        }

        if (props.manage_action === 'bulk') {
          setManageState({ action: 'bulk', confirmDeleteId: null, targetInstanceId: props.target_instance || null, editTargetId: null });
        }

        if (props.manage_action === 'bulk_confirm') {
          setManageState({ action: 'bulk_confirm', confirmDeleteId: null, targetInstanceId: props.target_instance || null, editTargetId: null });
        }

        if (props.manage_action === 'process') {
          setManageState({ action: null, confirmDeleteId: null, processView: 'menu' });
        }

        if (props.manage_action === 'back') {
          setManageState({
            action: null,
            confirmDeleteId: null,
            targetInstanceId: null,
            editTargetId: null,
            processView: null,
            pendingDaemon: false
          });
          setBulkState({ selectedIds: [] });
        }

        // Toggle the daemon flag in the *setup* views (before start).
        // This is read by every commit_* handler so the very first
        // spawn already goes through the init system when enabled.
        // NOTE: this handler does NOT need targetInstance — it only
        // flips a pending preference stored on manage_state.
        // Toggle the optional "run in directory" choice in the setup views.
        if (props.process_toggle_pending_workdir) {
          const cur = getManageState();
          setManageState({ pendingWorkdir: !cur.pendingWorkdir });
        }

        if (props.process_toggle_pending_daemon) {
          const cur = getManageState();
          setManageState({ pendingDaemon: !cur.pendingDaemon });
        }

        // ---------- BULK SELECTION HANDLERS ----------
        if (props.toggle_select) {
          const bulkState = getBulkState();
          const selectedIds = [...bulkState.selectedIds];
          const index = selectedIds.indexOf(props.toggle_select);

          if (index === -1) {
            selectedIds.push(props.toggle_select);
          } else {
            selectedIds.splice(index, 1);
          }

          setBulkState({ selectedIds });
        }

        if (props.clear_selection) {
          setBulkState({ selectedIds: [] });
        }

        // ---------- HELPERS ----------
        const isDropdownOpen = (key) => {
          const state = this.Storages.Get(uid, `dropdown-${key}`);
          return state && state.dropped === true;
        };

        const getVisibleInstances = (allInstances) => {
          const visible = [];
          const mains = allInstances.filter(i => i.Main === true);

          // Find which main is open (only one main layer can be open)
          let openMain = null;
          for (const main of mains) {
            if (isDropdownOpen(`inst-${main._id}`)) {
              openMain = main;
              break;
            }
          }

          const traverse = (instance, depth, parentOpen) => {
            if (!parentOpen) return;
            visible.push({ instance, depth });
            const ownOpen = isDropdownOpen(`inst-${instance._id}`);
            const children = allInstances.filter(i => i.OwnerID === instance._id);
            for (const child of children) {
              traverse(child, depth + 1, ownOpen);
            }
          };

          // Only traverse children of the open main
          if (openMain) {
            const children = allInstances.filter(i => i.OwnerID === openMain._id);
            for (const child of children) {
              traverse(child, 1, true);
            }
          }

          return visible;
        };

        // ---------- CLOSE OTHER MAIN DROPDOWNS ----------
        const closeOtherMainDropdowns = (currentMainId) => {
          const mains = instances.filter(i => i.Main === true);
          for (const main of mains) {
            if (main._id !== currentMainId) {
              const key = `dropdown-inst-${main._id}`;
              const state = this.Storages.Get(uid, key);
              if (state && state.dropped) {
                state.dropped = false;
                this.Storages.Set(uid, key, state);
              }
            }
          }
        };

        // ---------- CLOSE ALL CHILD DROPDOWNS OF A PARENT ----------
        const closeChildDropdowns = (parentId) => {
          const descendants = getAllDescendants(parentId, instances);
          for (const descId of descendants) {
            const key = `dropdown-inst-${descId}`;
            const state = this.Storages.Get(uid, key);
            if (state && state.dropped) {
              state.dropped = false;
              this.Storages.Set(uid, key, state);
            }
          }
        };

        // ---------- RENDER INSTANCE TREE (CLEAN) ----------
        const renderInstance = async (instance, depth = 0, isMain = false) => {
          const children = instances.filter(i => i.OwnerID === instance._id);
          const key = `inst-${instance._id}`;
          const count = children.length ? ` (${children.length})` : '';
          const prefix = isMain ? '' : '    '.repeat(depth) + '└─ ';
          const statusSuffix = getProcessStatusLabel(instance);

          // Capture state before DropDown for main close detection
          const stateBefore = this.Storages.Get(uid, `dropdown-${key}`);
          const wasOpenBefore = stateBefore?.dropped === true;
          const wasClicked = props.droprun === `dropdown-${key}`;

          // If this is a main instance and was clicked to open, close other main dropdowns
          if (isMain && wasClicked) {
            const currentState = this.Storages.Get(uid, `dropdown-${key}`);
            if (currentState && !currentState.dropped) {
              closeOtherMainDropdowns(instance._id);
            }
          }

          await this.DropDown(uid, key, async () => {
            // Calculate indentation for buttons based on depth
            const buttonIndent = '  '.repeat(depth + 1);

            // Group Add Child and Manage buttons horizontally with extra indentation
            this.Buttons(uid, [
              {
                name: this.TextColor.orange(`${buttonIndent}＋ Add Child`),
                props: { new_instance: true, parent_id: instance._id, page }
              },
              {
                name: this.TextColor.orange(`${buttonIndent}⚙️ Manage`),
                props: { page: 'manage', target_instance: instance._id }
              }
            ]);

            // Recursively render children
            for (const child of children) {
              await renderInstance(child, depth + 1, false);
            }
          }, {
            up_buttontext: `${prefix}${instance.Name}${count}${statusSuffix}`,
            down_buttontext: `${prefix}${instance.Name}${count}${statusSuffix}`,
            jumpTo: 0
          });

          // After DropDown, check if main was open and now closed -> close children
          const stateAfter = this.Storages.Get(uid, `dropdown-${key}`);
          const isNowClosed = stateAfter?.dropped === false;
          if (isMain && wasOpenBefore && isNowClosed) {
            closeChildDropdowns(instance._id);
          }
        };

        // ---------- RENDER MAIN PAGE ----------
        await this.Page(uid, '', async () => {
          const mains = instances.filter(i => i.Main === true);
          const liveCount = instances.filter(i => i.ProcessType && isRunLive(i)).length;
          await this.PinnedTop(uid, async () => {
            this.Text(uid, `${this.TextColor.brightCyan('◈ Instances')}${this.TextColor.dim(`   ${instances.length} total · ${liveCount} running`)}`);
          }, { separator: 'discrete' });
          if (mains.length === 0) {
            this.Text(uid, this.TextColor.dim('Nothing here yet — create the first instance below.'));
          }
          for (const main of mains) {
            await renderInstance(main, 0, true);
          }

        
          await this.PinnedBottom(uid, async () => {
            this.Button(uid, {
              name: this.TextColor.orange('＋ New'),
              props: { new_instance: true, page }
            });
            this.Button(uid, ' ');
            this.SideButton(uid, { name: '⚙️ Config', path: 'config' });

          },{separator : 'none'});
        });

        // ---------- RENDER MANAGE PAGE ----------
        await this.Page(uid, 'manage', async () => {
          let manageState = getManageState();
          let bulkState = getBulkState();

          // Determine target instance (use persistent state first, then prop)
          let targetInstanceId = manageState.targetInstanceId || props.target_instance;
          let targetInstance = targetInstanceId
            ? instances.find(i => i._id === targetInstanceId)
            : null;

          // ---------- OPTIONAL WORKING DIRECTORY (file explorer) ----------
          const wdPickerName = targetInstance ? `proc_wd_${targetInstance._id}` : 'proc_wd';
          const getPendingWorkdir = () => {
            if (!targetInstance || !getManageState().pendingWorkdir) return undefined;
            const sel = this.FileManager.GetSelected(uid, wdPickerName);
            if (sel.length === 0) return undefined;
            try {
              return fs.statSync(sel[0]).isDirectory() ? sel[0] : undefined;
            } catch (e) {
              return undefined;
            }
          };
          const renderWorkdirSelector = async () => {
            if (!targetInstance) return;
            const on = !!getManageState().pendingWorkdir;
            this.Button(uid, {
              name: on ? '📂 Run in directory: ON' : '📂 Run in directory: OFF',
              props: { process_toggle_pending_workdir: true, page: 'manage', target_instance: targetInstance._id }
            });
            if (on) {
              await this.File(uid, {
                name: wdPickerName,
                multiple: false,
                directoriesOnly: true,
                selectDirectories: true,
                startPath: targetInstance.ProcessWorkdir || os.homedir(),
                displayName: '📁 Select directory',
                itemsPerPage: 8
              });
              const sel = this.FileManager.GetSelected(uid, wdPickerName);
              this.Text(uid, sel.length > 0
                ? `Directory: ${sel[0]}`
                : 'Tip: press "Dir" in the browser, then pick a folder or "Select current".');
            }
          };

          // ---------- PROCESS ACTION HANDLERS (SyRun layer → FullBG) ----------
          if (props.process_action && targetInstance) {
            const _pa = props.process_action;
            const _id = targetInstance._id;
            const _refresh = async () => {
              instances = await SyInstances.Model.find();
              targetInstance = instances.find(i => i._id === targetInstanceId);
            };
            const _offline = (extra = {}) =>
              SyInstances.Model.update(_id, { ProcessId: null, Running: false, Status: 'Offline', ...extra });

            try {
              if (_pa === 'back') {
                // One level up: sub-view → process menu → instance actions.
                setManageState({
                  processView: getManageState().processView === 'menu' ? null : 'menu',
                  pendingDaemon: false, pendingAuto: false, pendingWorkdir: false
                });
              } else if (_pa === 'repo_ci_toggle') {
                const _key = `proc_repo_ci_${_id}`;
                const _cur = this.Storages.Get(uid, _key) ?? (await SyRepo.get(_id)).CI === true;
                this.Storages.Set(uid, _key, !_cur);
              } else if (['link_file', 'link_code', 'link_command', 'link_flow', 'link_repo'].includes(_pa)) {
                setManageState({ processView: _pa });
              } else if (_pa === 'toggle_pending_auto') {
                setManageState({ pendingAuto: !getManageState().pendingAuto });
              } else if (_pa === 'edit_source') {
                setManageState({ processView: `link_${targetInstance.ProcessType || 'file'}` });
              } else if (_pa === 'unlink') {
                await resetRun(targetInstance);
                await _offline({ ProcessType: null, ProcessSource: null, ProcessWorkdir: null });
                await SyRun.patch(_id, { Enabled: false, Locked: false });
                await _refresh();
                setManageState({ processView: 'menu', pendingDaemon: false, pendingAuto: false });
              } else if (_pa === 'stop') {
                haltRun(targetInstance);
                SyRepo.stopClone(_id);
                await SyRun.patch(_id, { Enabled: false });
                await _offline();
                await _refresh();
              } else if (_pa === 'start' || _pa === 'restart') {
                // FullBG spawns on the next render once Enabled is true.
                haltRun(targetInstance);
                await SyRun.patch(_id, { Enabled: true });
                await SyInstances.Model.update(_id, { Running: true, Status: 'Online' });
                if (targetInstance.ProcessType === 'repo'
                  && !['ready', 'cloning'].includes(SyRepo.cloneState(_id).state)) {
                  await SyRepo.startClone(targetInstance);
                }
                await _refresh();
              } else if (_pa === 'toggle_ci') {
                const _c = await SyRepo.get(_id);
                if (_c.CI || SyRepo.detect(SyRepo.dirFor(targetInstance))) {
                  await resetRun(targetInstance);
                  SyRepo.clearStatus(_id);
                  await SyRepo.save(_id, { CI: !_c.CI });
                  this.Storages.Delete(uid, `proc_repo_ci_${_id}`);
                }
              } else if (_pa === 'ci_config') {
                setManageState({ processView: 'ci' });
              } else if (_pa === 'ci_save') {
                const _old = await SyRepo.get(_id);
                const _int = this.Storages.Get(uid, `field_proc_ci_int_${_id}`);
                const _hook = this.Storages.Get(uid, `texteditor_proc_ci_hook_${_id}`);
                const _token = this.Storages.Get(uid, `field_proc_ci_token_${_id}`);
                await SyRepo.save(_id, {
                  Interval: String(Math.max(1, parseInt(_int ?? _old.Interval, 10) || 5)),
                  Hook: String(_hook ?? _old.Hook ?? ''),
                  Token: String(_token ?? _old.Token ?? '')
                });
                this.Storages.Delete(uid, `field_proc_ci_int_${_id}`);
                this.Storages.Delete(uid, `texteditor_proc_ci_hook_${_id}`);
                this.Storages.Delete(uid, `field_proc_ci_token_${_id}`);
                for (const _k of ['field_proc_repo_token', 'field_proc_repo_int', 'texteditor_proc_repo_hook']) {
                  this.Storages.Delete(uid, `${_k}_${_id}`);
                }
                if (_old.CI) await resetRun(targetInstance);
                setManageState({ processView: 'menu' });
              } else if (_pa === 'takeover') {
                await SyRun.acquire(_id, true);
              } else if (_pa === 'toggle_lock') {
                const _r = await SyRun.get(_id);
                await SyRun.patch(_id, { Locked: !_r.Locked });
              } else if (_pa === 'toggle_daemon') {
                const _r = await SyRun.get(_id);
                await setRunFlag(targetInstance, 'Daemon', 'daemon', !_r.Daemon);
              } else if (_pa === 'toggle_auto') {
                const _r = await SyRun.get(_id);
                await setRunFlag(targetInstance, 'AutoRestart', 'autoRestart', !_r.AutoRestart);
              } else if (_pa === 'commit_file') {
                const _sel = this.FileManager.GetSelected(uid, `proc_file_${_id}`);
                if (_sel.length > 0) {
                  await linkSource(targetInstance, 'file', _sel[0], null);
                  this.FileManager.ClearSelection(uid, `proc_file_${_id}`);
                  await _refresh();
                }
              } else if (_pa === 'commit_code') {
                const _code = this.Storages.Get(uid, `texteditor_proc_code_${_id}`) || '';
                if (_code.trim()) {
                  await linkSource(targetInstance, 'code', _code, null);
                  await _refresh();
                }
              } else if (_pa === 'commit_command') {
                const _cmd = String(this.Storages.Get(uid, `field_proc_cmd_${_id}`) || '').trim();
                if (_cmd) {
                  await linkSource(targetInstance, 'command', _cmd, getPendingWorkdir());
                  await _refresh();
                }
              } else if (_pa === 'commit_flow') {
                const _flow = this.Storages.Get(uid, `texteditor_proc_flow_${_id}`) || '';
                if (flowSteps(_flow).length > 0) {
                  await linkSource(targetInstance, 'flow', _flow, getPendingWorkdir());
                  await _refresh();
                }
              } else if (_pa === 'commit_repo') {
                // The "✓ Link & start" button of the repo setup form emits
                // `process_action: 'commit_repo'`. There was no handler for it,
                // so the form simply re-rendered unchanged. This closes the
                // loop: validate → link source → persist full repo config →
                // kick off the background clone.
                const _old = await SyRepo.get(_id);
                const _oldUrl = targetInstance.ProcessType === 'repo' ? targetInstance.ProcessSource : '';
                const _url = String(this.Storages.Get(uid, `field_proc_repo_url_${_id}`) ?? _oldUrl ?? '').trim();
                const _token = String(this.Storages.Get(uid, `field_proc_repo_token_${_id}`) ?? _old.Token ?? '').trim();
                const _branch = String(this.Storages.Get(uid, `field_proc_repo_branch_${_id}`) ?? _old.Branch ?? '').trim();
                const _flow = this.Storages.Get(uid, `texteditor_proc_repo_flow_${_id}`) ?? _old.Flow ?? '';
                const _ciOn = this.Storages.Get(uid, `proc_repo_ci_${_id}`) ?? _old.CI === true;
                const _int = String(this.Storages.Get(uid, `field_proc_repo_int_${_id}`) ?? _old.Interval ?? '5');
                const _hook = this.Storages.Get(uid, `texteditor_proc_repo_hook_${_id}`) ?? _old.Hook ?? '';
                const _err = SyRepo.preflight({ url: _url, token: _token, flow: _flow, branch: _branch });
                if (_err) {
                  this.Storages.Set(uid, `repo_form_${_id}`, _err);
                  await _refresh();
                } else {
                  this.Storages.Delete(uid, `repo_form_${_id}`);
                  await linkSource(targetInstance, 'repo', _url, null);
                  await SyRepo.save(_id, {
                    CI: !!_ciOn,
                    Interval: String(Math.max(1, parseInt(_int, 10) || 5)),
                    Hook: String(_hook || ''),
                    Token: _token, Branch: _branch, Flow: String(_flow || '')
                  });
                  await _refresh();
                  await SyRepo.startClone(targetInstance);
                  for (const _k of ['field_proc_repo_url', 'field_proc_repo_token', 'field_proc_repo_branch',
                    'texteditor_proc_repo_flow', 'proc_repo_ci', 'field_proc_repo_int', 'texteditor_proc_repo_hook']) {
                    this.Storages.Delete(uid, `${_k}_${_id}`);
                  }
                }
              }
            } catch (e) {
              this.Alert(uid, `Process action failed: ${e.message}`, { duration: 3500 });
            }

            manageState = getManageState();
            bulkState = getBulkState();
          }

          // Get visible instances based on target or all mains
          let visible = [];
          if (targetInstance) {
            // Show target instance and its children
            visible.push({ instance: targetInstance, depth: 0 });
            const children = instances.filter(i => i.OwnerID === targetInstance._id);
            for (const child of children) {
              visible.push({ instance: child, depth: 1 });
            }
          } else {
            // Show all main instances and their children by default
            const mains = instances.filter(i => i.Main === true);
            for (const main of mains) {
              visible.push({ instance: main, depth: 0 });
              const children = instances.filter(i => i.OwnerID === main._id);
              for (const child of children) {
                visible.push({ instance: child, depth: 1 });
              }
            }
          }

          // Title
          await this.PinnedTop(uid, async () => {
            this.Text(uid, `${this.TextColor.brightCyan('◈ Manage')}${targetInstance ? this.TextColor.dim('   ' + targetInstance.Name) : ''}`);
          }, { separator: 'discrete' });

          // CONFIRMATION VIEW (Direct Delete)
          if (manageState.confirmDeleteId) {
            const target = instances.find(i => i._id === manageState.confirmDeleteId);
            const targetName = target ? target.Name : 'Unknown';
            const descendants = getAllDescendants(manageState.confirmDeleteId, instances);

            this.Text(uid, `Delete "${targetName}"?`);
            if (descendants.length > 0) {
              this.Text(uid, `This will also delete ${descendants.length} child instance(s).`);
            }
            this.Buttons(uid, [
              {
                name: '✅ Yes, Delete',
                props: { do_delete: manageState.confirmDeleteId, page: 'manage' }
              },
              {
                name: '❌ Cancel',
                props: { manage_action: 'back', page: 'manage' }
              }
            ]);
          }
          // BULK CONFIRMATION VIEW
          else if (manageState.action === 'bulk_confirm') {
            const bulkState = getBulkState();
            const selectedIds = bulkState.selectedIds;
            let totalDescendants = 0;

            for (const id of selectedIds) {
              totalDescendants += getAllDescendants(id, instances).length;
            }

            this.Text(uid, `Delete ${selectedIds.length} selected instances?`);
            if (totalDescendants > 0) {
              this.Text(uid, `This will also delete ${totalDescendants} child instance(s).`);
            }
            this.Buttons(uid, [
              {
                name: '✅ Yes, Delete All',
                props: { bulk_delete: true, page: 'manage' }
              },
              {
                name: '❌ Cancel',
                props: { manage_action: 'back', page: 'manage' }
              }
            ]);
          }
          // BULK SELECTION VIEW
          else if (manageState.action === 'bulk') {
            this.Text(uid, '🔲 Select multiple instances:');
            this.Text(uid, `Selected: ${bulkState.selectedIds.length}`);

            if (visible.length === 0) {
              this.Text(uid, 'No visible instances.');
            } else {
              for (const { instance, depth } of visible) {
                const indent = '　'.repeat(depth);
                const typeIcon = instance.Main ? '🟢' : '└─';
                const isSelected = bulkState.selectedIds.includes(instance._id);
                const checkbox = isSelected ? '☑️' : '☐';

                this.Button(uid, {
                  name: `${indent}${checkbox} ${typeIcon} ${instance.Name}`,
                  props: { toggle_select: instance._id, page: 'manage', target_instance: manageState.targetInstanceId }
                });
              }
            }

            this.Button(uid, ' ');

            // Bulk action buttons
            if (bulkState.selectedIds.length > 0) {
              this.Buttons(uid, [
                {
                  name: '✏️ Bulk Rename',
                  props: { bulk_edit_name: true, page: 'manage', target_instance: manageState.targetInstanceId }
                },
                {
                  name: '🗑️ Bulk Delete',
                  props: { manage_action: 'bulk_confirm', page: 'manage', target_instance: manageState.targetInstanceId }
                },
                {
                  name: '❌ Clear Selection',
                  props: { clear_selection: true, page: 'manage', target_instance: manageState.targetInstanceId }
                }
              ]);
            }

            this.Button(uid, ' ');
            this.Button(uid, {
              name: '↩ Back',
              props: { manage_action: 'back', page: 'manage' }
            });
          }
          // PROCESS MANAGER VIEW (FullBG, driven by the SyRun layer)
          else if (manageState.processView) {
            const _pv = manageState.processView;
            const _tid = targetInstance ? targetInstance._id : undefined;
            const _go = (action) => ({ process_action: action, page: 'manage', target_instance: _tid });
            const _b = (name, action) => ({ name, props: _go(action) });

            // Shared footer of the setup views: start options + commit.
            const _startOptions = (commitAction) => {
              const _ms = getManageState();
              this.Buttons(uid, [
                {
                  name: _ms.pendingDaemon ? '🔧 Daemon ✓' : '🔧 Daemon',
                  props: { process_toggle_pending_daemon: true, page: 'manage', target_instance: _tid }
                },
                _b(_ms.pendingAuto ? '🔄 Auto-restart ✓' : '🔄 Auto-restart', 'toggle_pending_auto')
              ]);
              this.Button(uid, _b(this.TextColor.green('✓ Link & start'), commitAction));
            };

            this.Text(uid, this.TextColor.dim(`Process${targetInstance ? '  ·  ' + targetInstance.Name : ''}`));

            if (_pv === 'menu') {
              if (!targetInstance) {
                this.Text(uid, this.TextColor.dim('No target instance.'));
              } else if (!(targetInstance.ProcessType && targetInstance.ProcessSource)) {
                this.Text(uid, this.TextColor.dim('Nothing linked yet — pick a source:'));
                this.Buttons(uid, [_b('📄 File', 'link_file'), _b('📝 Code', 'link_code')]);
                this.Buttons(uid, [_b('💻 Command', 'link_command'), _b('🔗 Flow', 'link_flow')]);
                this.Buttons(uid, [_b('🐙 Repo', 'link_repo')]);
              } else {
                const _run = await SyRun.get(_tid);
                const _tags = [targetInstance.ProcessType];
                if (_run.Daemon) _tags.push('daemon');
                if (_run.AutoRestart) _tags.push('auto-restart');
                if (_run.Locked) _tags.push('locked');
                if ((await SyRepo.get(_tid)).CI) _tags.push('CI');
                this.Text(uid, `${isRunLive(targetInstance) ? this.TextColor.green('●') : this.TextColor.dim('○')} ${this.TextColor.dim(_tags.join(' · '))}`);

                const _notice = this.Storages.Get(uid, 'run_notice');
                if (_notice) {
                  this.Text(uid, this.TextColor.red(`⚠ ${_notice}`));
                  this.Storages.Delete(uid, 'run_notice');
                }

                // FullBG brings the process up and is the way into it.
                const _st = await renderRunWidget(targetInstance, _run);
                if (_st === 'cleared' || _st === 'changed') {
                  instances = await SyInstances.Model.find();
                  targetInstance = instances.find(i => i._id === targetInstanceId);
                }
                const _up = _st === 'up' || _st === 'changed';

                if (_st === 'cleared') {
                  this.Text(uid, this.TextColor.dim('Process unlinked from the widget.'));
                } else if (_st === 'clone') {
                  const _cl = SyRepo.cloneState(_tid);
                  if (_cl.state === 'cloning') {
                    watchClone(_tid);
                    this.Text(uid, this.TextColor.yellow(`⏳ ${_cl.msg}`));
                    this.Buttons(uid, [_b('⏹ Cancel clone', 'stop'), _b('↻ Refresh', 'refresh')]);
                  } else {
                    this.Text(uid, this.TextColor.red(`⚠ ${_cl.msg}`));
                    this.Buttons(uid, [_b('↻ Retry clone', 'start'), _b('✏ Edit source', 'edit_source'), _b('⛓ Unlink', 'unlink')]);
                  }
                } else if (_st === 'foreign') {
                  this.Text(uid, this.TextColor.dim('Driven by another session.'));
                  this.Buttons(uid, [_b('⇄ Take over', 'takeover')]);
                } else if (_run.Locked) {
                  // Locked: only the Enter button (plus a way to unlock).
                  const _row = [];
                  if (_up) {
                    _row.push({
                      name: this.TextColor.bgGreen(this.TextColor.black(' ▶ Enter ')),
                      props: { run_enter: 1, __skipLoadScreen: true },
                      action: () => enterRun(targetInstance)
                    });
                  } else {
                    _row.push(_b('▶ Start', 'start'));
                  }
                  _row.push(_b(this.TextColor.dim('🔓 Unlock'), 'toggle_lock'));
                  this.Buttons(uid, _row);
                } else {
                  this.Buttons(uid, [
                    _up ? _b('⏹ Stop', 'stop') : _b('▶ Start', 'start'),
                    _b('↻ Restart', 'restart'),
                    _b('🔒 Lock', 'toggle_lock')
                  ]);
                  this.Buttons(uid, [
                    _b(_run.Daemon ? '🔧 Daemon ✓' : '🔧 Daemon', 'toggle_daemon'),
                    _b(_run.AutoRestart ? '🔄 Auto-restart ✓' : '🔄 Auto-restart', 'toggle_auto')
                  ]);
                  this.Buttons(uid, [_b('✏ Edit source', 'edit_source'), _b('⛓ Unlink', 'unlink')]);

                  // ---------- Repo mode ----------
                  const _git = SyRepo.detect(SyRepo.dirFor(targetInstance));
                  if (_git) {
                    const _repo = await SyRepo.get(_tid);
                    this.Text(uid, this.TextColor.dim(`⎇ ${_git.branch || '(detached HEAD)'}  ·  ${_git.root}`));
                    if (_repo.CI) {
                      const _s = SyRepo.status(_tid);
                      watchCi(_tid);
                      const _color = _s && _s.level === 'ok' ? 'green' : _s && _s.level === 'error' ? 'red' : 'dim';
                      this.Text(uid, this.TextColor[_color](
                        `CI every ${_repo.Interval}s  ·  ${_s ? `${_s.msg}  ·  checked ${new Date(_s.at).toLocaleTimeString()}` : 'waiting for the first check'}`
                      ));
                    }
                    const _ciRow = [];
                    if (_git.branch || _repo.CI) {
                      _ciRow.push(_b(_repo.CI ? this.TextColor.green('⟳ CI: ON') : '⟳ CI: OFF', 'toggle_ci'));
                    }
                    _ciRow.push(_b('⚙ CI settings', 'ci_config'));
                    this.Buttons(uid, _ciRow);
                  }

                  // ---------- Execution history ----------
                  const _hist = SyRepo.history(_tid);
                  if (_hist.length) {
                    this.Text(uid, this.TextColor.dim(`Last runs (${SyRepo.RUNS}):`));
                    for (const _line of _hist) {
                      this.Text(uid, this.TextColor.dim(_line.replace(`[${_tid}] `, '')));
                    }
                  }
                }
              }
            } else if (_pv === 'link_file') {
              this.Text(uid, this.TextColor.dim('Pick the .js file to run in the background:'));
              await this.File(uid, {
                name: `proc_file_${targetInstance._id}`,
                multiple: false,
                filter: (itemPath, isDir) => isDir || itemPath.toLowerCase().endsWith('.js'),
                startPath: os.homedir(),
                displayName: '📁 Select .js File',
                itemsPerPage: 8
              });
              const _sel = this.FileManager.GetSelected(uid, `proc_file_${targetInstance._id}`);
              if (_sel.length > 0) {
                this.Text(uid, `› ${_sel[0]}`);
                _startOptions('commit_file');
              }
            } else if (_pv === 'link_code') {
              this.Text(uid, this.TextColor.dim('Write the code to run in the background:'));
              await this.TextEditor(uid, `proc_code_${targetInstance._id}`, {
                label: 'Process Code',
                title: `Code: ${targetInstance.Name}`,
                initialValue: targetInstance.ProcessType === 'code' && targetInstance.ProcessSource
                  ? targetInstance.ProcessSource
                  : '// Node.js code\nconsole.log("hello from process");\n'
              });
              _startOptions('commit_code');
            } else if (_pv === 'link_command') {
              this.Text(uid, this.TextColor.dim('Command line to run in the background:'));
              await renderWorkdirSelector();
              this.Field(uid, `proc_cmd_${targetInstance._id}`, {
                label: 'Command',
                initialValue: targetInstance.ProcessType === 'command' ? (targetInstance.ProcessSource || '') : '',
                maxWidth: 60
              });
              _startOptions('commit_command');
            } else if (_pv === 'link_flow') {
              this.Text(uid, this.TextColor.dim('Command flow — one command per line, run in order:'));
              await renderWorkdirSelector();
              await this.TextEditor(uid, `proc_flow_${targetInstance._id}`, {
                label: 'Command Flow',
                title: `Flow: ${targetInstance.Name}`,
                initialValue: targetInstance.ProcessType === 'flow' && targetInstance.ProcessSource
                  ? targetInstance.ProcessSource
                  : '# one command per line\n# echo "step one"\n# node app.js\n'
              });
              _startOptions('commit_flow');
            } else if (_pv === 'link_repo' && targetInstance) {
              const _repo = await SyRepo.get(_tid);
              const _ciOn = this.Storages.Get(uid, `proc_repo_ci_${_tid}`) ?? _repo.CI === true;
              this.Text(uid, this.TextColor.dim('GitHub repository (URL or owner/repo). Press Enter to confirm each field.'));
              this.Field(uid, `proc_repo_url_${_tid}`, {
                label: 'Repo',
                initialValue: targetInstance.ProcessType === 'repo' ? (targetInstance.ProcessSource || '') : '',
                maxWidth: 80
              });
              this.Field(uid, `proc_repo_token_${_tid}`, {
                label: 'Fine-grained token (private only)', initialValue: _repo.Token || '', maxWidth: 80
              });
              this.Field(uid, `proc_repo_branch_${_tid}`, {
                label: 'Branch (empty = default)', initialValue: _repo.Branch || '', maxWidth: 40
              });
              this.Text(uid, this.TextColor.dim('Init flow, run inside the clone, one command per line:'));
              await this.TextEditor(uid, `proc_repo_flow_${_tid}`, {
                label: 'Init Flow',
                title: `Init flow: ${targetInstance.Name}`,
                initialValue: _repo.Flow || '# npm install\n# node app.js\n'
              });
              this.Button(uid, _b(_ciOn ? this.TextColor.green('⟳ CI: ON') : '⟳ CI: OFF', 'repo_ci_toggle'));
              if (_ciOn) {
                this.Field(uid, `proc_repo_int_${_tid}`, {
                  label: 'Check every (seconds)', initialValue: String(_repo.Interval || '5'), maxWidth: 6
                });
                await this.TextEditor(uid, `proc_repo_hook_${_tid}`, {
                  label: 'Down/Up Flow',
                  title: `CI hook: ${targetInstance.Name}`,
                  initialValue: _repo.Hook || '# npm install\n# npm run build\n'
                });
              }
              // What the button will actually submit.
              const _vUrl = String(this.Storages.Get(uid, `field_proc_repo_url_${_tid}`)
                ?? (targetInstance.ProcessType === 'repo' ? targetInstance.ProcessSource : '') ?? '').trim();
              const _vFlow = this.Storages.Get(uid, `texteditor_proc_repo_flow_${_tid}`) ?? _repo.Flow;
              this.Button(uid, {
                name: this.TextColor.dim(`Ready to send: repo ${_vUrl ? '✓' : '✗ empty'} · ${SyRepo.lines(_vFlow).length} command(s)`)
              });
              _startOptions('commit_repo');
              const _err = this.Storages.Get(uid, `repo_form_${_tid}`);
              if (_err) this.Button(uid, { name: this.TextColor.red(`⚠ ${_err}`) });
            } else if (_pv === 'ci' && targetInstance) {
              const _repo = await SyRepo.get(_tid);
              this.Field(uid, `proc_ci_token_${_tid}`, {
                label: 'Token (private repos)',
                initialValue: _repo.Token || '',
                maxWidth: 80
              });
              this.Field(uid, `proc_ci_int_${_tid}`, {
                label: 'Check every (seconds)',
                initialValue: String(_repo.Interval || '5'),
                maxWidth: 6
              });
              this.Text(uid, this.TextColor.dim('Optional flow run between down and up, one command per line:'));
              await this.TextEditor(uid, `proc_ci_hook_${_tid}`, {
                label: 'Down/Up Flow',
                title: `CI hook: ${targetInstance.Name}`,
                initialValue: _repo.Hook || '# npm install\n# npm run build\n'
              });
              this.Button(uid, _b(this.TextColor.green('✓ Save CI settings'), 'ci_save'));
            }

            // The only return button of this view.
            this.Button(uid, { name: this.TextColor.dim('↩ Back'), props: _go('back') });
          }
          // DEFAULT: ACTION SELECTION
          else {
            this.Text(uid, 'Instance Actions:');

            // Show the target instance name
            if (targetInstance) {
              this.Text(uid, `Target: ${targetInstance.Name}`);
            }

            this.Buttons(uid, [
              {
                name: '✏️ Rename',
                props: { manage_action: 'edit', page: 'manage', target_instance: targetInstanceId }
              },
              {
                name: '🗑️ Delete',
                props: { manage_action: 'delete', page: 'manage', target_instance: targetInstanceId }
              },
              {
                name: '🔧 Process',
                props: { manage_action: 'process', page: 'manage', target_instance: targetInstanceId }
              },
              {
                name: '🔲 Bulk',
                props: { manage_action: 'bulk', page: 'manage', target_instance: targetInstanceId }
              }
            ]);
          }

          // Single return button: the confirm / bulk / process views carry their own.
          if (!manageState.confirmDeleteId && !manageState.action && !manageState.processView) {
            this.Button(uid, {
              name: this.TextColor.dim('↩ Instances'),
              props: { page: '' }
            });
          }
        });
      },
      { linked: [Config],syappInit : async ({ mainFuncName, syapp, userConfig, sessions }) => {
        // ------------------------------------------------------------------
        // Resolve the SyDB target from the FIRST positional CLI arg.
        //
        // Example:
        //   node SyAPP.js MyApp.js prodDB
        //     → args[0] = "prodDB"   → SyDB.Connect("prodDB")
        //   node SyAPP.js MyApp.js
        //     → args[0] = undefined  → SyDB.Connect(mainFuncName)
        //
        // this.Args() is invoked with { initMode: true } so it works
        // outside a build context (syappInit runs before any LoadScreen
        // and therefore before any userBuild exists). The handler is
        // called with the resolved args array, and args[0] — when not
        // null/undefined/empty — becomes the SyDB.Connect target.
        // ------------------------------------------------------------------
        let dbTarget = mainFuncName;
        try {
          await this.Args(
            null,
            async (args) => {
              if (Array.isArray(args) && args.length > 0) {
                const first = args[0];
                if (first !== undefined && first !== null && String(first).trim() !== '') {
                  dbTarget = String(first);
                }
              }
            },
            { initMode: true }
          );
        } catch (e) {
          console.error('[Sy syappInit] Args resolution failed:', e && e.message);
        }

        await SyDB.Connect(dbTarget)

        // ---------- ACID BOOT SWEEP ----------
        // One-shot full reconciliation BEFORE the first screen renders.
        // Guarantees no orphan process and no stale ProcessId can
        // survive a restart, a crash, or a manual DB wipe. Also prunes
        // dead entries from the SyPM registry so --list starts clean.
        try {
          const instances = await SyInstances.Model.find();
          const stats = await SyLink.reconcile(instances);
          const total = stats.killedOrphans + stats.clearedRefs
                      + stats.adoptedRefs + stats.repairedRefs + stats.reaped;
          if (total > 0) {
            console.log(
              `[Sy ACID boot] killedOrphans=${stats.killedOrphans} ` +
              `clearedRefs=${stats.clearedRefs} adoptedRefs=${stats.adoptedRefs} ` +
              `repairedRefs=${stats.repairedRefs} reaped=${stats.reaped}`
            );
          }
        } catch (e) {
          console.error('[Sy ACID boot] sweep failed:', e && e.message);
        }
      } }
    );
  }
}

export default Sy;

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { nowIso, tailText } from './util.mjs';

const TERMINAL_TYPES = new Set(['turn.completed', 'turn.failed']);

export function buildArgs({ cfg, task, summaryFile, isResume }) {
  const codex = cfg.codex || {};
  const sandbox = task.sandbox || codex.sandbox || 'danger-full-access';
  const approvalArgs = codex.autoApprove === false ? [] : ['-a', 'never'];
  const common = ['--skip-git-repo-check', '--json', '-o', summaryFile];

  // exec resume 不支持 -s/--sandbox，只能用 -c 覆盖。
  const resumeSandboxArgs = ['-c', `sandbox_mode="${sandbox}"`];

  const cfgArgs = [];
  if (codex.networkAccess && sandbox === 'workspace-write') {
    cfgArgs.push('-c', 'sandbox_workspace_write.network_access=true');
  }
  if (task.model || codex.model) {
    cfgArgs.push('--model', task.model || codex.model);
  }
  for (const a of codex.extraArgs || []) cfgArgs.push(a);

  if (isResume) {
    return [...approvalArgs, 'exec', 'resume', ...common, ...resumeSandboxArgs, ...cfgArgs, task.thread_id, '-'];
  }
  return [
    '-s',
    sandbox,
    ...approvalArgs,
    'exec',
    ...common,
    ...cfgArgs,
    '-C',
    task.workspace,
    '-',
  ];
}

function cleanEnv(cfg) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    // 不把 AionUi 的会话级变量带给 Codex，避免它误认为自己运行在 AionUi 会话内。
    if (k.startsWith('AIONUI_')) continue;
    env[k] = v;
  }
  Object.assign(env, cfg.codex?.env || {});
  return env;
}

/**
 * 运行一次 codex exec（新任务或 resume）。返回结构化结果。
 */
export function runCodex({ cfg, task, prompt, isResume, timeoutMs, onSpawn }) {
  return new Promise((resolve) => {
    const taskDir = path.join(cfg.dataDir, 'tasks', task.id);
    fs.mkdirSync(taskDir, { recursive: true });
    const summaryFile = path.join(taskDir, `last_message_${task.attempts || 1}.md`);
    const eventsFile = path.join(taskDir, `events_${task.attempts || 1}.jsonl`);
    const stderrFile = path.join(taskDir, `stderr_${task.attempts || 1}.log`);
    const eventsStream = fs.createWriteStream(eventsFile, { flags: 'a' });
    const stderrStream = fs.createWriteStream(stderrFile, { flags: 'a' });

    const args = buildArgs({ cfg, task, summaryFile, isResume });
    const child = spawn(cfg.codex.command || 'codex', args, {
      cwd: task.workspace,
      env: cleanEnv(cfg),
      detached: true, // 单独进程组，超时可整组杀掉
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const state = {
      threadId: task.thread_id || null,
      lastMessage: '',
      messages: [],
      fileChanges: [],
      turnFailed: null,
      errors: [],
      eventCount: 0,
      timedOut: false,
      killed: false,
      exitCode: null,
      signal: null,
      stderrTail: '',
      startedAt: nowIso(),
      endedAt: null,
      argv: args,
    };

    const maxEvents = cfg.execution?.maxOutputEvents || 5000;
    let stdoutBuf = '';
    let stderrBuf = '';

    const handleLine = (line) => {
      if (!line.trim()) return;
      state.eventCount += 1;
      if (state.eventCount <= maxEvents) eventsStream.write(line + '\n');
      const ev = (() => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })();
      if (!ev) return;
      if (ev.type === 'thread.started' && ev.thread_id) state.threadId = ev.thread_id;
      if (ev.type === 'turn.failed') state.turnFailed = ev.error || ev;
      if (ev.type === 'error' && ev.message) state.errors.push(String(ev.message));
      const item = ev.item;
      if (item) {
        if (item.type === 'agent_message' && item.text) {
          state.lastMessage = item.text;
          state.messages.push(item.text);
        }
        if (item.type === 'file_change' && Array.isArray(item.changes)) {
          for (const c of item.changes) if (c.path) state.fileChanges.push(c.path);
        }
        if (item.type === 'error' && item.message) state.errors.push(String(item.message));
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        handleLine(line);
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk;
      stderrStream.write(chunk);
      if (stderrBuf.length > 8000) stderrBuf = stderrBuf.slice(-8000);
    });

    child.on('spawn', () => {
      if (typeof onSpawn === 'function') onSpawn(child.pid);
    });

    child.stdin.on('error', () => {});
    child.stdin.write(prompt);
    child.stdin.end();

    let timer = null;
    let killTimer = null;
    if (timeoutMs && timeoutMs > 0) {
      timer = setTimeout(() => {
        state.timedOut = true;
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch {
          try {
            child.kill('SIGTERM');
          } catch {}
        }
        killTimer = setTimeout(() => {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            try {
              child.kill('SIGKILL');
            } catch {}
          }
        }, 10_000);
      }, timeoutMs);
    }

    const finish = (code, signal) => {
      if (state.finished) return;
      state.finished = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (stdoutBuf.trim()) handleLine(stdoutBuf);
      state.exitCode = code;
      state.signal = signal;
      state.endedAt = nowIso();
      state.stderrTail = tailText(stderrBuf, 4000);

      let summary = '';
      try {
        summary = fs.readFileSync(summaryFile, 'utf8').trim();
      } catch {}
      if (!summary) summary = state.lastMessage || '';
      state.lastMessage = summary;

      eventsStream.end();
      stderrStream.end();
      resolve({
        ...state,
        summaryFile,
        eventsFile,
        stderrFile,
        summary,
      });
    };

    child.on('error', (err) => {
      state.errors.push(`spawn_error: ${err.message}`);
      finish(-1, null);
    });
    child.on('close', (code, signal) => finish(code, signal));
  });
}

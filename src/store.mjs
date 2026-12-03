import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWriteJson, readJsonSafe } from './util.mjs';
import { BadRequest } from './tasks.mjs';
import {
  normalizeProjectKey, projectSessionScope, explicitProjectSessionScope, projectSessionKind,
} from './project-sessions.mjs';

export class TaskStore {
  constructor(cfg) {
    this.cfg = cfg;
    this.dir = path.join(cfg.dataDir, 'tasks');
    this.idemFile = path.join(cfg.dataDir, 'idempotency.json');
    this.projectSessionsFile = path.join(cfg.dataDir, 'project-sessions.json');
    this.projectSessionsLock = `${this.projectSessionsFile}.lock`;
    // 项目规范（communication-compact-r2）：一次建立、按 project_key+workspace
    // 复用、带版本号。独立文件 + 独立锁——不与 project-sessions.json 共用任何
    // 锁或数据（r3 修复：之前误用 _withProjectSessionsLock，它固定读 sessions
    // 数据传入回调，导致规范文件被串入 sessions 内容、跨项目并发更新互相覆盖）。
    this.projectNotesFile = path.join(cfg.dataDir, 'project-notes.json');
    this.projectNotesLock = `${this.projectNotesFile}.lock`;
    this.tasks = new Map();
    this.idem = readJsonSafe(this.idemFile, {}) || {};
    fs.mkdirSync(this.dir, { recursive: true });
  }

  _readProjectNotes() {
    const stored = readJsonSafe(this.projectNotesFile, null);
    if (!stored || stored.version !== 1 || !stored.notes || typeof stored.notes !== 'object') {
      return { version: 1, notes: {} };
    }
    return stored;
  }

  _projectNotesKey(projectKey, workspace) {
    return `${projectKey}\u0000${path.resolve(workspace || '')}`;
  }

  /**
   * 读项目规范。返回 null 表示这个项目还没有建立过规范——调用方据此区分
   * 「没有规范」和「规范是空字符串」，前者不向 Agent 声称有规范存在。
   */
  getProjectNotes(projectKey, workspace) {
    if (!projectKey) return null;
    const data = this._readProjectNotes();
    return data.notes[this._projectNotesKey(projectKey, workspace)] || null;
  }

  /**
   * 建立或更新项目规范。语义是「一次建立、按版本复用」：同一 key 再次写入
   * 就是新版本（version+1）。旧版本不丢弃——被替换的版本进 prior_versions
   * （保留最近 10 版），历史版本可读（r3：此前只留当前版，规范改错了无法
   * 追溯上一版写的什么）。内容截断在写入处（tasks.submit 已截 20000）。
   */
  setProjectNotes({ projectKey, workspace, notes, taskId }) {
    if (!projectKey || typeof notes !== 'string' || !notes.trim()) {
      throw new BadRequest('project notes 需要 project_key 与非空 notes');
    }
    const result = this._withProjectNotesLock((data) => {
      const key = this._projectNotesKey(projectKey, workspace);
      const existing = data.notes?.[key] || null;
      const prior = existing ? [...(existing.prior_versions || []), {
        version: existing.version,
        notes: existing.notes,
        established_by_task_id: existing.established_by_task_id || null,
        updated_at: existing.updated_at || null,
      }].slice(-10) : [];
      const next = {
        project_key: projectKey,
        workspace: path.resolve(workspace || ''),
        notes: notes.trim(),
        version: (Number(existing?.version) || 0) + 1,
        established_by_task_id: taskId || existing?.established_by_task_id || null,
        updated_at: new Date().toISOString(),
        prior_versions: prior,
      };
      data.notes = { ...(data.notes || {}), [key]: next };
      return { changed: true, value: next };
    });
    return result || { changed: false, value: null };
  }

  /**
   * 读历史版本：当前条目的 prior_versions 里找指定版本号。找不到返回 null
   * （版本号超出保留窗口、或这个项目从来没有规范）——调用方如实呈现，不造。
   */
  getProjectNotesVersion(projectKey, workspace, version) {
    const entry = this.getProjectNotes(projectKey, workspace);
    const wanted = Number(version);
    if (!entry || !Number.isInteger(wanted)) return null;
    if (entry.version === wanted) return { version: entry.version, notes: entry.notes, updated_at: entry.updated_at };
    const prior = Array.isArray(entry.prior_versions)
      ? entry.prior_versions.find((item) => Number(item?.version) === wanted) : null;
    return prior ? { version: prior.version, notes: prior.notes, updated_at: prior.updated_at } : null;
  }

  /**
   * 项目规范专用锁。与 sessions 锁分开：两边数据互不串写，规范的高频更新
   * 也不会和会话登记互相阻塞。结构同 sessions 锁（pid+token，30s 强制过期）。
   */
  _withProjectNotesLock(change) {
    let fd;
    let token;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      token = crypto.randomBytes(12).toString('hex');
      try {
        fd = fs.openSync(this.projectNotesLock, 'wx', 0o600);
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, created_at: Date.now() }));
        break;
      } catch (err) {
        if (fd !== undefined) {
          try { fs.closeSync(fd); } catch {}
          fd = undefined;
        }
        if (err.code !== 'EEXIST') throw err;

        const lock = readJsonSafe(this.projectNotesLock, null);
        let ownerAlive = false;
        if (Number.isInteger(lock?.pid) && lock.pid > 0) {
          try {
            process.kill(lock.pid, 0);
            ownerAlive = true;
          } catch (checkError) {
            ownerAlive = checkError.code === 'EPERM';
          }
        }
        let lockAge = 0;
        try { lockAge = Date.now() - fs.statSync(this.projectNotesLock).mtimeMs; } catch {}
        if (ownerAlive || lockAge < 30_000) return { locked: false };
        try { fs.unlinkSync(this.projectNotesLock); } catch {}
      }
    }
    if (fd === undefined) return { locked: false };

    try {
      const data = this._readProjectNotes();
      const result = change(data);
      if (result?.changed) atomicWriteJson(this.projectNotesFile, data);
      return result?.value;
    } finally {
      try { fs.closeSync(fd); } catch {}
      const lock = readJsonSafe(this.projectNotesLock, null);
      if (lock?.token === token) {
        try { fs.unlinkSync(this.projectNotesLock); } catch {}
      }
    }
  }

  load() {
    let files = [];
    try {
      files = fs.readdirSync(this.dir).filter((f) => f.endsWith('.json'));
    } catch {}
    for (const f of files) {
      const t = readJsonSafe(path.join(this.dir, f));
      if (t && t.id) this.tasks.set(t.id, t);
    }
    this._seedLegacyProjectSessions();
    return this;
  }

  _seedLegacyProjectSessions() {
    if (fs.existsSync(this.projectSessionsFile)) return;
    const latest = new Map();
    for (const task of this.tasks.values()) {
      let projectKey;
      try { projectKey = normalizeProjectKey(task.project_key); } catch { continue; }
      if (!projectKey || task.status !== 'completed' || task.backend !== 'aionui'
        || typeof task.workspace !== 'string'
        || !/^[A-Za-z0-9_-]{4,100}$/.test(task.conversation_id || '')
        || typeof task.accepted_native_msg_id !== 'string' || !task.accepted_native_msg_id.trim()
        || typeof task.accepted_native_turn_id !== 'string' || !task.accepted_native_turn_id.trim()
        || task.aionui_status?.turn_confirmed !== true) {
        continue;
      }
      const finishedAt = Date.parse(task.finished_at || '');
      if (!Number.isFinite(finishedAt)) continue;
      // 没有 agent 的任务不能推断成 Codex。这里补的是早期数据，一旦把一条
      // 没记 Agent 的会话种进 project-sessions.json，之后所有「同项目同目录
      // 同 Agent 复用」都会把它当成 Codex 的会话。宁可少种一条。
      if (!task.agent) continue;
      const workspace = path.resolve(task.workspace);
      const agent = task.agent;
      const scope = projectSessionScope(projectKey, workspace, agent);
      const current = latest.get(scope);
      if (!current || finishedAt > current.finishedAt) {
        latest.set(scope, { finishedAt, task, projectKey, workspace, agent });
      }
    }

    if (!latest.size) return;
    this._withProjectSessionsLock((data) => {
      let changed = false;
      for (const [scope, item] of latest) {
        if (data.sessions[scope]) continue;
        data.sessions[scope] = {
          kind: 'project_slot',
          project_key: item.projectKey,
          workspace: item.workspace,
          agent: item.agent,
          state: 'ready',
          task_id: item.task.id,
          conversation_id: item.task.conversation_id,
          created_at: item.task.finished_at,
          updated_at: new Date().toISOString(),
        };
        changed = true;
      }
      return { changed, value: undefined };
    });
  }

  save(task) {
    task.updated_at = new Date().toISOString();
    this.tasks.set(task.id, task);
    atomicWriteJson(path.join(this.dir, `${task.id}.json`), task);
  }

  get(id) {
    return this.tasks.get(id) || null;
  }

  all() {
    return [...this.tasks.values()].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  }

  findByIdem(key) {
    if (!key) return null;
    const id = this.idem[key];
    return id ? this.get(id) : null;
  }

  bindIdem(key, id) {
    if (!key) return;
    this.idem[key] = id;
    atomicWriteJson(this.idemFile, this.idem);
  }

  _readProjectSessions() {
    if (!fs.existsSync(this.projectSessionsFile)) return { version: 1, sessions: {} };
    const stored = readJsonSafe(this.projectSessionsFile, null);
    if (!stored || stored.version !== 1 || !stored.sessions || typeof stored.sessions !== 'object') {
      throw new Error('project session store is unreadable; refusing to create or rebind project sessions');
    }
    return stored;
  }

  _withProjectSessionsLock(change) {
    let fd;
    let token;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      token = crypto.randomBytes(12).toString('hex');
      try {
        fd = fs.openSync(this.projectSessionsLock, 'wx', 0o600);
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, created_at: Date.now() }));
        break;
      } catch (err) {
        if (fd !== undefined) {
          try { fs.closeSync(fd); } catch {}
          fd = undefined;
        }
        if (err.code !== 'EEXIST') throw err;

        const lock = readJsonSafe(this.projectSessionsLock, null);
        let ownerAlive = false;
        if (Number.isInteger(lock?.pid) && lock.pid > 0) {
          try {
            process.kill(lock.pid, 0);
            ownerAlive = true;
          } catch (checkError) {
            ownerAlive = checkError.code === 'EPERM';
          }
        }
        let lockAge = 0;
        try { lockAge = Date.now() - fs.statSync(this.projectSessionsLock).mtimeMs; } catch {}
        if (ownerAlive || lockAge < 30_000) return { locked: false };
        try { fs.unlinkSync(this.projectSessionsLock); } catch {}
      }
    }
    if (fd === undefined) return { locked: false };

    try {
      const data = this._readProjectSessions();
      const result = change(data);
      if (result?.changed) atomicWriteJson(this.projectSessionsFile, data);
      return result?.value;
    } finally {
      try { fs.closeSync(fd); } catch {}
      const lock = readJsonSafe(this.projectSessionsLock, null);
      if (lock?.token === token) {
        try { fs.unlinkSync(this.projectSessionsLock); } catch {}
      }
    }
  }

  // 项目复用只看项目槽。显式绑定登记（`kind: 'explicit_binding'`）是「哪条
  // ChatGPT 对话绑过哪个会话」的流水，不回答「这个项目默认用哪个会话」；
  // 把它算进来会让同一项目的多条绑定看起来像「项目关联了多个 Agent」。
  listProjectSessions(projectKey, workspace) {
    const { sessions } = this._readProjectSessions();
    return Object.values(sessions).filter((session) =>
      projectSessionKind(session) === 'project_slot'
      && session?.project_key === projectKey && session?.workspace === workspace
    );
  }

  getProjectSession(projectKey, workspace, agent) {
    const session = this._readProjectSessions().sessions[projectSessionScope(projectKey, workspace, agent)];
    if (!session || projectSessionKind(session) !== 'project_slot') return null;
    return session;
  }

  claimProjectSession({ projectKey, workspace, agent, taskId }) {
    const scope = projectSessionScope(projectKey, workspace, agent);
    const result = this._withProjectSessionsLock((data) => {
      const existing = data.sessions[scope];
      if (existing) {
        if (existing.state === 'ready' && existing.conversation_id) {
          return { value: { status: 'ready', session: existing } };
        }
        if (existing.state === 'creating' && existing.task_id === taskId) {
          return { value: { status: 'claimed', session: existing } };
        }
        return { value: { status: existing.state || 'busy', session: existing } };
      }

      const now = new Date().toISOString();
      const session = {
        kind: 'project_slot',
        project_key: projectKey,
        workspace,
        agent,
        state: 'creating',
        task_id: taskId,
        conversation_id: null,
        created_at: now,
        updated_at: now,
      };
      data.sessions[scope] = session;
      return { changed: true, value: { status: 'claimed', session } };
    });
    return result || { status: 'busy', session: null };
  }

  /**
   * 把一个任务的会话登记为项目默认位。
   *
   * 默认位只有一格：它回答「这个项目在这个 Agent 下，只给 project_key 时该用
   * 哪个会话」。任务跑在别的会话上并不矛盾——那说明这条任务另有明确目标
   * （调用方点名了会话，或来自某条对话的权威绑定），默认位不需要跟着改，更
   * 不能因此拒绝派发。所以这里只在「默认位正空着」或「默认位就是这条会话」
   * 时写入，其余情况原样保留并如实说明。
   *
   * 仍然拒绝的只有两种，都代表真实的并发/归属冲突：
   *   · 这条会话已经是同一 workspace 下另一个项目的默认位；
   *   · 默认位正在被另一个任务创建中（此刻写进去会抢掉那次创建）。
   */
  bindProjectSession({ projectKey, workspace, agent, taskId, conversationId }) {
    const scope = projectSessionScope(projectKey, workspace, agent);
    const result = this._withProjectSessionsLock((data) => {
      const otherProject = Object.values(data.sessions).find((session) =>
        projectSessionKind(session) === 'project_slot'
        && session?.project_key !== projectKey
        && session?.workspace === workspace
        && session?.agent === agent
        && session?.state === 'ready'
        && session?.conversation_id === conversationId
      );
      if (otherProject) {
        return { value: { ok: false, conflict: true, reason: 'conversation_bound_to_other_project', session: otherProject } };
      }

      const existing = data.sessions[scope];
      if (existing?.state === 'creating' && existing.task_id !== taskId) {
        return { value: { ok: false, conflict: true, session: existing } };
      }
      if (existing?.state === 'ready' && existing.conversation_id
        && existing.conversation_id !== conversationId) {
        return { value: { ok: true, kept_other: true, session: existing } };
      }
      // 状态未确认的默认位是另一条任务留下的待核对记录，不能被这次写入抹掉。
      if (existing && existing.state !== 'ready' && existing.state !== 'creating') {
        return { value: { ok: true, kept_other: true, session: existing } };
      }
      const now = new Date().toISOString();
      data.sessions[scope] = {
        ...(existing || {}),
        kind: 'project_slot',
        project_key: projectKey,
        workspace,
        agent,
        state: 'ready',
        task_id: taskId,
        conversation_id: conversationId,
        created_at: existing?.created_at || now,
        updated_at: now,
      };
      return { changed: true, value: { ok: true, session: data.sessions[scope] } };
    });
    return result || { ok: false, busy: true };
  }

  /**
   * 用户明确把一个已有会话指定给当前 ChatGPT 对话。
   *
   * 两种记录分开：
   *
   *   · `explicit_binding`（四段键，带会话号）只回答「这条对话绑过这个会话」。
   *     同一项目同一 Agent 下可以有很多条，互不占位、互不阻挡。
   *   · `project_slot`（三段键）是这个项目这个 Agent 的默认会话，只服务
   *     「调用方只给 project_key、不给会话」的复用路径。
   *
   * 显式绑定本身永远成功（唯一的拒绝是这条会话已经绑在另一个项目下，那会真的
   * 把两个项目的工作混进一个会话）。项目默认位要不要跟着改，是另一件事，由
   * `takeover` 和调用方提供的证据决定：
   *
   *   · 默认位空着 → 写进去；
   *   · 已经是这条会话 → 原样保留（跑过任务的 task_id 也不动）；
   *   · 是别的会话，且那条会话还有活着的 ChatGPT 绑定 → 不动，两条对话各走
   *     各的绑定，项目复用仍指向原会话；
   *   · 是别的会话，且已经没有任何绑定指向它（解绑后留下的历史记录）→ 让位
   *     给用户这次明确的选择。历史记录不能永远占着默认位。
   *   · 默认位正被另一条任务创建中、或状态待核对 → 不动。那是那条任务的运行
   *     状态，不是历史痕迹。
   *
   * 结果里的 `slot_outcome` 如实说明默认位发生了什么，调用方据此记账，不再靠
   * 「绑定失败」来表达「默认位没动」。
   */
  bindExplicitProjectSession({
    projectKey, workspace, agent, conversationId,
    takeover = false, hasRealWork = null, hasLiveBinding = null, requireSlot = false,
  }) {
    const slotScope = projectSessionScope(projectKey, workspace, agent);
    const bindingScope = explicitProjectSessionScope(projectKey, workspace, agent, conversationId);
    const result = this._withProjectSessionsLock((data) => {
      // 同一条原生会话不能同时属于两个项目：那等于两个项目的任务共用一个
      // 上下文。这条与「同项目多会话」无关，仍然拒绝。
      const otherProject = Object.values(data.sessions).find((session) =>
        session?.project_key !== projectKey
        && session?.workspace === workspace
        && session?.agent === agent
        && session?.state === 'ready'
        && session?.conversation_id === conversationId
      );
      if (otherProject) {
        return { value: { ok: false, conflict: true, reason: 'conversation_bound_to_other_project', session: otherProject } };
      }

      const slot = data.sessions[slotScope];
      // 走「项目默认会话」这条语义的调用方（MCP 的项目绑定工具）要的就是一格
      // 默认位，不接受「另一条会话也记上了」这种结果：那会让它宣称的复用目标
      // 与实际派发目标不一致。显式绑定这条主路径不受此限。
      if (requireSlot && slot && (slot.state !== 'ready' || slot.conversation_id !== conversationId)) {
        return { value: { ok: false, conflict: true, reason: 'project_already_bound', session: slot } };
      }

      const now = new Date().toISOString();
      const previous = data.sessions[bindingScope];
      data.sessions[bindingScope] = {
        kind: 'explicit_binding',
        project_key: projectKey,
        workspace,
        agent,
        state: 'ready',
        source: 'explicit_user_binding',
        task_id: null,
        conversation_id: conversationId,
        created_at: previous?.created_at || now,
        updated_at: now,
      };

      let slotOutcome;
      let replaced = null;
      // 只有空位和 ready 位可以被这次明确选择写入。`creating` 是另一条任务
      // 正在进行中的建会话占位，`uncertain` 是还没核对的占位——两种都带着
      // 属于那条任务的状态，写进去会把它抹掉，等于让同一个项目并发建出两条
      // 会话，或者丢掉一条需要人工核对的记录。
      const slotState = slot ? (slot.state ?? 'ready') : 'ready';
      if (slotState !== 'ready') {
        slotOutcome = 'kept_other';
      } else if (!slot?.conversation_id) {
        data.sessions[slotScope] = {
          ...(slot || {}),
          kind: 'project_slot',
          project_key: projectKey,
          workspace,
          agent,
          state: 'ready',
          source: 'explicit_user_binding',
          task_id: slot?.task_id ?? null,
          conversation_id: conversationId,
          created_at: slot?.created_at || now,
          updated_at: now,
        };
        slotOutcome = 'owned';
      } else if (slot.conversation_id === conversationId) {
        slot.updated_at = now;
        slotOutcome = 'reused';
      } else if (slot.state === 'ready' && takeover
        && this._projectSlotReleasable(slot, { hasLiveBinding, hasRealWork })) {
        const previousSlot = { ...slot };
        data.sessions[slotScope] = {
          ...slot,
          kind: 'project_slot',
          state: 'ready',
          source: 'explicit_user_binding',
          task_id: null,
          conversation_id: conversationId,
          updated_at: now,
        };
        replaced = previousSlot;
        slotOutcome = 'moved';
      } else {
        slotOutcome = 'kept_other';
      }

      return {
        changed: true,
        value: {
          ok: true,
          created: !previous,
          replaced,
          slot_outcome: slotOutcome,
          session: data.sessions[bindingScope],
          slot: data.sessions[slotScope] || null,
        },
      };
    });
    return result || { ok: false, busy: true };
  }

  /**
   * 项目默认位能不能让给用户这次明确的选择。
   *
   * 调用方能判断「还有没有活着的绑定指向那条会话」时，以它为准：有绑定就说明
   * 另一个 ChatGPT 对话还在用那条会话，默认位让开反而会让那个对话的复用路径
   * 改变。没有这条信息时退回旧依据——跑过任务的默认位不动。
   */
  _projectSlotReleasable(slot, { hasLiveBinding = null, hasRealWork = null } = {}) {
    if (typeof hasLiveBinding === 'function') {
      return hasLiveBinding(slot.conversation_id) !== true;
    }
    if (slot.task_id) return false;
    return !(typeof hasRealWork === 'function' && hasRealWork(slot.conversation_id));
  }

  /**
   * 解除 ChatGPT 绑定时，把这条会话的显式登记一起释放。
   *
   * 显式登记只回答「这条对话绑过这个会话」，解绑之后就过期了，必须删掉——否则
   * 它会一直参与「这条会话属于哪个项目」的判定，把后来的合法绑定挡在外面。
   *
   * 项目默认位是另一回事：它代表这个项目最近一次实际工作的会话，跑过任务的
   * 不动（那是工作状态，不是这次绑定留下的痕迹）。没跑过任务的、且确实是这次
   * 绑定写进去的，一并释放。
   *
   * `stillBound` 由调用方给出：同一条会话如果还有别的 ChatGPT 对话在用，两条
   * 记录都不能删，否则会把那条对话的登记和项目默认位一起抹掉。
   */
  releaseExplicitBindingForConversation(conversationId, { stillBound = false } = {}) {
    if (typeof conversationId !== 'string' || !conversationId) return 0;
    if (stillBound) return 0;
    const result = this._withProjectSessionsLock((data) => {
      let removed = 0;
      for (const [scope, session] of Object.entries(data.sessions)) {
        if (session?.conversation_id !== conversationId) continue;
        if (projectSessionKind(session) === 'explicit_binding') {
          delete data.sessions[scope];
          removed += 1;
          continue;
        }
        if (session.source !== 'explicit_user_binding') continue;
        if (session.task_id) continue;
        delete data.sessions[scope];
        removed += 1;
      }
      return removed ? { changed: true, value: removed } : { value: 0 };
    });
    return result || 0;
  }

  markProjectSessionUncertain({ projectKey, workspace, agent, taskId }) {
    const scope = projectSessionScope(projectKey, workspace, agent);
    const result = this._withProjectSessionsLock((data) => {
      const existing = data.sessions[scope];
      if (!existing || existing.task_id !== taskId || existing.state !== 'creating') {
        return { value: false };
      }
      existing.state = 'uncertain';
      existing.updated_at = new Date().toISOString();
      return { changed: true, value: true };
    });
    return result === true;
  }

  releaseProjectSessionClaim({ projectKey, workspace, agent, taskId }) {
    const scope = projectSessionScope(projectKey, workspace, agent);
    const result = this._withProjectSessionsLock((data) => {
      const existing = data.sessions[scope];
      if (!existing || existing.task_id !== taskId || existing.state !== 'creating') {
        return { value: false };
      }
      delete data.sessions[scope];
      return { changed: true, value: true };
    });
    return result === true;
  }
}

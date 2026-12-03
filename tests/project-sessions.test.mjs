import assert from "node:assert/strict";
import test from "node:test";
import {
  findReusableProjectConversation,
  normalizeProjectKey,
} from "../src/project-sessions.mjs";

function completedTask(overrides = {}) {
  return {
    id: "task-1",
    status: "completed",
    backend: "aionui",
    agent: "codex",
    project_key: "project.alpha-1",
    workspace: "/work/project",
    conversation_id: "conv_1234",
    accepted_native_msg_id: "msg-1",
    accepted_native_turn_id: "turn-1",
    aionui_status: { turn_confirmed: true },
    finished_at: "2026-11-12T10:00:00.000Z",
    ...overrides,
  };
}

test("normalizes missing project keys to null and accepts safe ASCII keys", () => {
  assert.equal(normalizeProjectKey(undefined), null);
  assert.equal(normalizeProjectKey(null), null);
  assert.equal(normalizeProjectKey(""), null);
  assert.equal(normalizeProjectKey("project.Iteration_2-7"), "project.Iteration_2-7");
});

test("rejects invalid project keys with the specified error", () => {
  for (const value of [
    42,
    " ",
    " leading",
    "trailing ",
    "bad/key",
    "bad\nkey",
    "项目:迭代_2-7",
    "bad:key",
    "x".repeat(81),
  ]) {
    assert.throws(() => normalizeProjectKey(value), { message: "INVALID_PROJECT_KEY" });
  }
});

test("does not reuse a conversation when no project key is supplied", () => {
  const tasks = [completedTask()];
  assert.equal(findReusableProjectConversation(tasks, { workspace: "/work/project" }), null);
  assert.equal(findReusableProjectConversation(tasks, { projectKey: null, workspace: "/work/project" }), null);
});

test("returns the most recently finished matching conversation", () => {
  const tasks = [
    completedTask({ id: "older", conversation_id: "conv_old1", finished_at: "2026-11-10T10:00:00Z" }),
    completedTask({ id: "newer", conversation_id: "conv_new2", finished_at: "2026-11-12T10:00:00Z" }),
  ];
  assert.equal(
    findReusableProjectConversation(tasks, { projectKey: "project.alpha-1", workspace: "/work/project" }),
    "conv_new2",
  );
});

test("does not reuse failed, unconfirmed, other-workspace, or other-agent tasks", () => {
  const tasks = [
    completedTask({ id: "failed", status: "failed", finished_at: "2026-11-15T10:00:00Z" }),
    completedTask({ id: "uncertain", aionui_status: { turn_confirmed: false }, finished_at: "2026-11-15T10:00:00Z" }),
    completedTask({ id: "other-workspace", workspace: "/work/other", finished_at: "2026-11-15T10:00:00Z" }),
    completedTask({ id: "other-agent", agent: "claude", finished_at: "2026-11-15T10:00:00Z" }),
  ];
  assert.equal(
    findReusableProjectConversation(tasks, { projectKey: "project.alpha-1", workspace: "/work/project" }),
    null,
  );
});

test("rejects malformed conversation IDs", () => {
  const tasks = [
    completedTask({ conversation_id: "abc" }),
    completedTask({ id: "slashes", conversation_id: "conv/1234" }),
    completedTask({ id: "unicode", conversation_id: "会话1234" }),
  ];
  assert.equal(
    findReusableProjectConversation(tasks, { projectKey: "project.alpha-1", workspace: "/work/project" }),
    null,
  );
});

test("requires both accepted native IDs and a valid finish time", () => {
  const tasks = [
    completedTask({ id: "missing-message", accepted_native_msg_id: " " }),
    completedTask({ id: "missing-turn", accepted_native_turn_id: "" }),
    completedTask({ id: "invalid-finish", finished_at: "not-a-date" }),
  ];
  assert.equal(
    findReusableProjectConversation(tasks, { projectKey: "project.alpha-1", workspace: "/work/project" }),
    null,
  );
});

test("excludes the current task by ID", () => {
  const tasks = [
    completedTask({ id: "current", conversation_id: "conv_curr", finished_at: "2026-11-12T11:00:00Z" }),
    completedTask({ id: "previous", conversation_id: "conv_prev", finished_at: "2026-11-12T10:00:00Z" }),
  ];
  assert.equal(
    findReusableProjectConversation(tasks, {
      projectKey: "project.alpha-1",
      workspace: "/work/project",
      excludeTaskId: "current",
    }),
    "conv_prev",
  );
});

test("matches the requested agent and workspace exactly", () => {
  const tasks = [completedTask({ agent: "claude" })];
  assert.equal(
    findReusableProjectConversation(tasks, {
      projectKey: "project.alpha-1",
      workspace: "/work/project",
      agent: "claude",
    }),
    "conv_1234",
  );
  assert.equal(
    findReusableProjectConversation([completedTask()], {
      projectKey: "project.alpha-1",
      workspace: "/work/Project",
    }),
    null,
  );
});

test("two conversations bind two sessions of one project without colliding", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { TaskStore } = await import("../src/store.mjs");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "store-release-"));
  const store = new TaskStore({ dataDir }).load();
  const workspace = "/Users/example/chatgpt-aion-bridge/workspaces/demo-research";
  try {
    // 第一个会话拿到项目默认位。
    const first = store.bindExplicitProjectSession({
      projectKey: "demo-research", workspace, agent: "claude", conversationId: "aaaaaaaa",
    });
    assert.equal(first.ok, true);
    assert.equal(first.slot_outcome, "owned");

    // 同项目同 Agent 的第二个会话：登记成立，默认位仍归第一个。过去这里返回
    // 冲突，真实后果是同项目的第二条会话永远绑不上。
    const second = store.bindExplicitProjectSession({
      projectKey: "demo-research", workspace, agent: "claude", conversationId: "bbbbbbbb",
      takeover: true,
      hasLiveBinding: (id) => id === "aaaaaaaa",
    });
    assert.equal(second.ok, true);
    assert.equal(second.slot_outcome, "kept_other");
    assert.equal(second.session.conversation_id, "bbbbbbbb");
    assert.equal(store.getProjectSession("demo-research", workspace, "claude").conversation_id, "aaaaaaaa");

    // 两条登记都在，默认位只有一条：项目复用不会被第二条绑定搅乱。
    assert.equal(store.listProjectSessions("demo-research", workspace).length, 1);

    // 解绑第一个：它的登记和默认位一起释放，第二个的登记不动。
    assert.equal(store.releaseExplicitBindingForConversation("aaaaaaaa"), 2);
    assert.equal(store.getProjectSession("demo-research", workspace, "claude"), null);
    assert.equal(store.bindExplicitProjectSession({
      projectKey: "demo-research", workspace, agent: "claude", conversationId: "bbbbbbbb",
    }).slot_outcome, "owned");

    // 跑过任务的默认位是实际工作状态，不能被解绑抹掉。
    store.bindProjectSession({
      projectKey: "other", workspace, agent: "codex", taskId: "task_x", conversationId: "cccccccc",
    });
    assert.equal(store.releaseExplicitBindingForConversation("cccccccc"), 0);
    assert.ok(store.getProjectSession("other", workspace, "codex"));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("an explicit bind never overwrites a slot another task is still creating", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { TaskStore } = await import("../src/store.mjs");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "store-creating-"));
  const store = new TaskStore({ dataDir }).load();
  const workspace = "/Users/example/chatgpt-aion-bridge";
  try {
    // 另一条任务已经认领了默认位、会话还没建出来（state=creating，无会话号）。
    const claim = store.claimProjectSession({
      projectKey: "chatgpt-aion-bridge", workspace, agent: "claude", taskId: "task_creating",
    });
    assert.equal(claim.status, "claimed");

    const bound = store.bindExplicitProjectSession({
      projectKey: "chatgpt-aion-bridge", workspace, agent: "claude", conversationId: "ab11e8e6",
      takeover: true, hasLiveBinding: () => false,
    });
    // 登记本身成立，但不能把那次创建中的占位抹掉——否则同一个项目会并发建出
    // 两条会话，正在建的那条也会失去归属记录。
    assert.equal(bound.ok, true);
    assert.equal(bound.slot_outcome, "kept_other");
    const slot = store.getProjectSession("chatgpt-aion-bridge", workspace, "claude");
    assert.equal(slot.state, "creating");
    assert.equal(slot.task_id, "task_creating");
    assert.equal(slot.conversation_id, null);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a stale default slot left by an unbound chat yields to a new explicit bind", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { TaskStore } = await import("../src/store.mjs");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "store-stale-"));
  const store = new TaskStore({ dataDir }).load();
  const workspace = "/Users/example/chatgpt-aion-bridge";
  try {
    // 现场形状：默认位指向 160edef8，带一条已完成任务的 task_id，而当初建立它的
    // ChatGPT 绑定早已解除。历史记录不该继续挡住这个项目的新绑定。
    store.bindProjectSession({
      projectKey: "chatgpt-aion-bridge", workspace, agent: "claude",
      taskId: "task_old", conversationId: "160edef8",
    });
    const result = store.bindExplicitProjectSession({
      projectKey: "chatgpt-aion-bridge", workspace, agent: "claude", conversationId: "ab11e8e6",
      takeover: true,
      hasLiveBinding: () => false,
      hasRealWork: (id) => id === "160edef8",
    });
    assert.equal(result.ok, true);
    assert.equal(result.slot_outcome, "moved");
    assert.equal(result.replaced.conversation_id, "160edef8");
    assert.equal(store.getProjectSession("chatgpt-aion-bridge", workspace, "claude").conversation_id, "ab11e8e6");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("legacy seeding never files an agentless task under Codex", async () => {
  // 现场数据里有 7 条 aionui 任务没记 agent。project-sessions.json 一旦丢失，
  // 这些任务会被重新种进映射表；过去它用 `task.agent || 'codex'` 兜底，等于
  // 把一条身份不明的会话登记成 Codex 的，之后所有同项目复用都会派到 Codex。
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { TaskStore } = await import("../src/store.mjs");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "store-seed-"));
  const tasksDir = path.join(dataDir, "tasks");
  fs.mkdirSync(tasksDir, { recursive: true });
  const base = {
    status: "completed",
    backend: "aionui",
    project_key: "seed-project",
    workspace: "/work/seed",
    conversation_id: "dddddddd",
    accepted_native_msg_id: "msg_1",
    accepted_native_turn_id: "turn_1",
    aionui_status: { turn_confirmed: true },
    finished_at: "2026-11-20T01:00:00.000Z",
  };
  try {
    fs.writeFileSync(path.join(tasksDir, "task_a.json"), JSON.stringify({ ...base, id: "task_agentless" }));
    fs.writeFileSync(path.join(tasksDir, "task_b.json"), JSON.stringify({ ...base, id: "task_claude", agent: "claude" }));
    const store = new TaskStore({ dataDir }).load();

    // 有 agent 的那条正常种进去。
    assert.equal(store.getProjectSession("seed-project", "/work/seed", "claude")?.conversation_id, "dddddddd");
    // 没 agent 的那条不许被记成 codex。
    assert.equal(store.getProjectSession("seed-project", "/work/seed", "codex"), null);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

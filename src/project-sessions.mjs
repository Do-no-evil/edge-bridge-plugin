const PROJECT_KEY_PATTERN = /^[A-Za-z0-9._-]{1,80}$/;
const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9_-]{4,100}$/;

function invalidProjectKey() {
  return new Error("INVALID_PROJECT_KEY");
}

/**
 * Validate and preserve a project key. Missing keys are represented as null.
 */
export function normalizeProjectKey(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") throw invalidProjectKey();

  if (raw.length > 80
    || raw.trim() !== raw
    || /[\u0000-\u001f\u007f-\u009f]/u.test(raw)
    || !PROJECT_KEY_PATTERN.test(raw)) {
    throw invalidProjectKey();
  }

  return raw;
}

export function projectSessionScope(projectKey, workspace, agent) {
  return JSON.stringify([projectKey, workspace, agent]);
}

/**
 * 显式绑定登记的键：把会话号也放进键里。
 *
 * `projectSessionScope` 的三段键表达「这个项目在这个 Agent 下默认用哪个会话」，
 * 一个项目一个 Agent 只有一格。AionUi 里一个项目本来就能有多个同 Agent 的原生
 * 会话，不同 ChatGPT 对话各绑一个；用三段键记它们，第二个绑定必然撞上第一个，
 * 于是报「这个项目已经路由到另一条会话」。
 *
 * 四段键让同项目同 Agent 的多条登记并存：它们只回答「这条对话绑过这个会话」，
 * 不占项目复用槽，也不阻挡别人。
 */
export function explicitProjectSessionScope(projectKey, workspace, agent, conversationId) {
  return JSON.stringify([projectKey, workspace, agent, conversationId]);
}

/** 记录是项目复用槽，还是某个 ChatGPT 对话的显式绑定登记。缺省按项目槽处理。 */
export function projectSessionKind(session) {
  return session?.kind === 'explicit_binding' ? 'explicit_binding' : 'project_slot';
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function finishedAtMillis(value) {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? millis : null;
}

/**
 * Find the newest completed, confirmed AionUi conversation for one exact
 * project and workspace. Failed or uncertain tasks are never reusable.
 */
export function findReusableProjectConversation(
  tasks,
  { projectKey, workspace, agent = "codex", excludeTaskId } = {},
) {
  if (projectKey === null || projectKey === undefined || !Array.isArray(tasks)) return null;

  let newest = null;
  let newestMillis = -Infinity;

  for (const task of tasks) {
    if (!task
      || (excludeTaskId !== undefined && task.id === excludeTaskId)
      || task.status !== "completed"
      || task.backend !== "aionui"
      || task.agent !== agent
      || task.project_key !== projectKey
      || task.workspace !== workspace
      || typeof task.conversation_id !== "string"
      || !CONVERSATION_ID_PATTERN.test(task.conversation_id)
      || !isNonEmptyString(task.accepted_native_msg_id)
      || !isNonEmptyString(task.accepted_native_turn_id)
      || task.aionui_status?.turn_confirmed !== true) {
      continue;
    }

    const finishedAt = finishedAtMillis(task.finished_at);
    if (finishedAt === null || finishedAt <= newestMillis) continue;

    newest = task.conversation_id;
    newestMillis = finishedAt;
  }

  return newest;
}

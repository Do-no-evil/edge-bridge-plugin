import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isWorkspaceAllowed } from './config.mjs';

function allowedWorkspace(cfg, workspace) {
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace) || !isWorkspaceAllowed(cfg, workspace)) return false;
  let real;
  try { real = fs.realpathSync(path.resolve(workspace)); } catch { return false; }
  const roots = cfg.agentLoop?.workspaceAllowlist;
  if (!Array.isArray(roots) || roots.length === 0) return false;
  return roots.some((root) => {
    try {
      const realRoot = fs.realpathSync(path.resolve(root));
      return real === realRoot || real.startsWith(`${realRoot}${path.sep}`);
    } catch { return false; }
  });
}

export class BridgeWorkerDispatcherAdapter {
  constructor({ cfg, manager } = {}) {
    if (!cfg?.agentLoop || !manager?.submit) throw new TypeError('Dispatcher adapter requires cfg and TaskManager.submit');
    this.cfg = cfg;
    this.manager = manager;
  }

  async dispatch(input = {}) {
    const settings = this.cfg.agentLoop;
    const task = input.task || {};
    const event = input.event || {};
    // 两套续派各自有开关：本地模型审查用 autoContinueEnabled，ChatGPT 原生
    // 审查用 chatgptReviewAutoContinue。只认前者会让一个已显式打开 ChatGPT
    // 续派的部署永远派不出去（错误还被记成「未启用」，看不出是配置读错）。
    const optIn = input.decision?.review_source === 'chatgpt'
      ? settings.chatgptReviewAutoContinue === true
      : settings.autoContinueEnabled === true;
    if (!optIn) throw new Error('worker_dispatch_opt_in_disabled');
    if (input.decision?.decision !== 'revise' || !String(input.decision.next_prompt || '').trim()) throw new Error('reviewer_revise_decision_required');
    if (!['completed', 'late_completed'].includes(event.outcome) || event.evidence?.source_verified !== true) throw new Error('verified_completion_event_required');
    if (event.task_id !== (task.task_id || task.id)) throw new Error('completion_task_anchor_mismatch');
    if (task.aionui_status?.awaiting_approval === true || task.user_action_required === true) throw new Error('worker_is_waiting_for_user_approval');
    if (task.backend !== 'aionui' || typeof task.conversation_id !== 'string' || !task.conversation_id) throw new Error('worker_conversation_required');
    if (event.conversation_id !== task.conversation_id || !event.turn_id || !event.message_id) throw new Error('completion_anchor_mismatch');
    const turnId = task.accepted_native_turn_id || task.aionui_status?.turn_id;
    const messageId = task.accepted_native_msg_id || task.aionui_message_id || task.aionui_status?.msg_id;
    if (event.turn_id !== turnId || event.message_id !== messageId) throw new Error('completion_anchor_mismatch');
    if (event.outcome === 'completed' && task.status !== 'completed') throw new Error('worker_completion_status_mismatch');
    if (event.outcome === 'late_completed'
      && (task.aionui_status?.reconciliation?.status !== 'late_completed'
        || task.aionui_status?.reconciliation?.matched !== true
        || task.aionui_status?.reconciliation?.message_anchor_verified !== true)) throw new Error('late_completion_proof_missing');
    if (!allowedWorkspace(this.cfg, task.workspace) || path.resolve(event.workspace || '') !== path.resolve(task.workspace || '')) throw new Error('worker_workspace_not_allowlisted');
    const projectKey = task.project_key;
    const allowlist = Array.isArray(settings.allowedProjectKeys) ? settings.allowedProjectKeys : [];
    if (typeof projectKey !== 'string' || !projectKey || event.project_key !== projectKey || !allowlist.includes(projectKey)) {
      throw new Error('worker_project_not_explicitly_allowed');
    }
    const roundLimit = Math.min(3, Math.max(0, Number(settings.maxRounds ?? 3) || 0));
    if (!Number.isSafeInteger(input.round) || input.round < 1 || input.round > roundLimit) throw new Error('dispatcher_round_limit_reached');
    const expectedKey = `agent-loop:${crypto.createHash('sha256')
      .update(`${task.id}|${input.round}|${event.event_id}`).digest('hex').slice(0, 48)}`;
    if (input.idempotency_key !== expectedKey) throw new Error('dispatcher_idempotency_key_invalid');
    const prompt = String(input.prompt || '').trim();
    if (!prompt || prompt.length > 200_000) throw new Error('worker_prompt_invalid');
    // 续派必须落在「那条已经核验过的 ChatGPT 对话」上。
    //
    // 过去这里不传 `chatgpt_conversation_id`，`TaskManager.submit()` 只能退回
    // presence 心跳推断：哪个标签开着就派给哪条对话。实测后果是续派串到另一条
    // 绑定上（父任务在 6afe5581，子任务落到 6afd065a）。父任务记录里已经存着
    // 派发时核验过的对话 ID，这里必须显式带下去；父任务没有对话记录说明它
    // 本就不是经 ChatGPT 派发的，此时无法保证不串线，只能拒绝。
    const chatgptConversationId = typeof task.chatgpt_conversation_id === 'string'
      ? task.chatgpt_conversation_id : '';
    if (!chatgptConversationId) throw new Error('worker_chatgpt_conversation_missing');
    const { task: next, duplicate } = this.manager.submit({
      prompt,
      // 短 goal 随续派下传（communication-compact-r3）：父任务有显式 goal 就沿用
      // ——目的行不必再从增量 prompt 里机械提取。没有就如实不传。
      ...(typeof task.goal === 'string' && task.goal.trim() ? { goal: task.goal.trim().slice(0, 2000) } : {}),
      backend: 'aionui',
      agent: task.agent,
      workspace: path.resolve(task.workspace),
      conversation_id: task.conversation_id,
      chatgpt_conversation_id: chatgptConversationId,
      project_key: projectKey,
      parent_id: task.task_id || task.id,
      round: input.round,
      previous_summary: task.summary,
      timeout_seconds: task.timeout_seconds,
      idempotency_key: input.idempotency_key,
      agent_loop_role: 'worker',
    });
    if (!next?.id || next.conversation_id !== task.conversation_id
      || path.resolve(next.workspace || '') !== path.resolve(task.workspace)
      || next.project_key !== projectKey
      || next.chatgpt_conversation_id !== chatgptConversationId) {
      if (next?.status === 'queued') {
        try { this.manager.cancel?.(next.id); } catch {}
      }
      throw new Error('worker_dispatch_scope_mismatch');
    }
    return {
      task_id: next.id,
      duplicate: Boolean(duplicate),
      conversation_id: next.conversation_id,
      project_key: next.project_key,
      chatgpt_conversation_id: next.chatgpt_conversation_id,
    };
  }
}


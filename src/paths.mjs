import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Bridge 自己的目录结构常量。
 *
 * 这些路径以前是写死的 `/Users/sirius/chatgpt-aion-bridge/...`。在作者的 Mac 上
 * 看不出问题，但换一台机器（或云端 agent 的 checkout）就全崩：测试里临时目录
 * 建在 checkout 根下，源码却只认作者主目录，于是每一条都报 INVALID_WORKSPACE /
 * WORKSPACE_NOT_ALLOWED，看起来像功能坏了，其实是路径写死了。
 *
 * 现在按本文件位置算出来：仓库根 = src 的上级。生产环境（LaunchAgent 跑的就是
 * 这份目录）算出来与原来的字面量完全相同，行为不变；换机器则跟着 checkout 走。
 */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 固定的 demo 工作目录：所有原生 AionUI 连通性测试都只允许落在这里。 */
export const DEMO_WORKSPACE = path.join(REPO_ROOT, 'workspaces', 'demo-research');

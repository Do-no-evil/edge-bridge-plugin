# 中文报告写作规范

用户手工精简、去除防御性表达后的报告是后续同类写作的优先范本。中文研究报告直接写事实、产品、商业关联与结论；删去重复结论、空泛过渡、套话和免责声明式防御表达。保留必要的来源、数字口径和未核实项，用简短明确的句子说明。

# 飞书文档操作边界

AionUi 原生 Agent 负责本地分析、源码修改和使用 fake CLI 的测试；不得从 Aion Shell 启动 `lark-cli` 或使用其他命令直接读写飞书 Docx。飞书文档由 ChatGPT Host 通过 Bridge MCP 专用工具操作：读取使用 `feishu_read_doc`；增补现有文档先调用 `feishu_docx_insert_preflight`，向用户展示固定目标、revision 和完整章节并取得明确授权后，再以完全相同的参数调用 `feishu_docx_insert`。创建新文档使用 `feishu_docx_preflight` / `feishu_docx_publish`。

预检摘要不代表授权。写入超时按结果不确定处理，不自动重试；先通过 Bridge 只读回读核对。不得放宽 Keychain ACL、关闭审批保护或把凭据写入普通文件。

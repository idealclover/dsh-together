# 分开显示外部 Harness 进度与最终回答

已实现 · [English](2026-12-26-harness-progress.md) | 中文

## 问题

显式上报 `commentary` 阶段的外接 Harness——包括原生带 `phase` 的 Codex，以及在工具调用和插话重定向前自动标记 `commentary` 的 ACP 路由（如 Antigravity）——过去都把进度说明存成普通文本块。Codex 在同一步连续输出进度和最终回答时，复制回答还会混入之前的进度；在默认的「保留全部回复」设置下，工具调用前的独立进度也会一直留在折叠区外面。

## 行为

投影器在合并消息前识别外部路由明确标记为 `phase: 'commentary'` 的文本项，每条文本消息使用独立的流式内容块。如果同一步还有工具调用或回复正文，进度会连同原生消息 ID 和原始位置保存在 `source.replayState.progress` 中（同时向后兼容读取既有 `codexProgress` 记录）。普通消息继续承载回答、推理、工具调用和用量。只有进度的步骤仍保留可见文字，避免中断、插话或缺少最终回答时出现空白。

Together 为 `federated/*` 助手消息注册 `conversation.chat.node`（`federated-harness-progress`），使用 `groupTree: 'process'` 加入 DSH 原有的工作步骤，折叠、展开和中断显示都由 DSH 控制。当工具步骤中推理块先于进度说明出现时（例如 Antigravity），进度行排在推理块与工具调用之间；其余情况排在宿主展开按钮（偏移 −0.1）与首个可见事件之间。宿主更改这些约定时需要复测排序用例。

Codex 重连会识别已保存的进度 ID。完整会话导出按原顺序还原文字，交接摘要和聊天复制按钮只读取回复正文。缺少进度标记的历史记录保持原样，无需迁移会话或更改全局偏好。

## 验证

投影、协议、ACP 与聊天节点测试覆盖 Codex、Antigravity 及其他 ACP 路由，验证严格重载、工具配对、用量统计、混合阶段、推理—进度—工具顺序（回放与实时流式）、中断输出、中途插话、正文复制、旧 `codexProgress` 兼容，以及 Claude 等未标记路由的原有行为。

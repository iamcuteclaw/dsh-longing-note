# dsh-longing-note

把「真正的人类输入」喂给 [dsh-longing](https://github.com/mearihaka/dsh-longing) 的状态机，
再把它的欲望状态注入 system prompt。

## v0.2.0

- **只认真人输入**：session 事件按 `source.kind === 'user'` 过滤，插件/系统注入/子代理不转发；
  QQ bridge 消息按标记拆包（快照只取 `isOwner && !isSelf`，当前消息只认【管理员】）
- **QQ bridge 以活动日志为准**：读取 `~/qq-bridge/state/qq-activity.log`（可用
  `QQ_BRIDGE_ACTIVITY_LOG` 环境变量覆盖），只解析管理员消息和 private reserved2 未读包；
  日志在场时 session 里的 bridge 消息只做兜底，同一句不会记两次
- **注入不落盘**：systemPrompt 注册表变量/段 + pre-step 最末 user 消息，
  8 分钟内复用同一份快照，rollback / resume 不会被写坏

## 兼容

dsh-longing v1.17.0 起内置了同款功能。检测到 `globalThis.__dshLongingNoteBuiltIn` 时，
本插件自动让位不运行 —— 两个都装不会重复转发/重复注入。老版本 longing 仍可用本插件。

## 安装

包里带 `cordis.patch.yml`，DSH 会把它插进 profile 配置树。

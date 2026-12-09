# Changelog

## 0.1.1 (for IC 0.4.0) - 2026-12-09

- 适配主模组 ImmersiveCinematics 0.4.0：Forge 1.20.1 附属依赖 `[0.4.0,0.5)`，模组显示名中的版本串为 `0.1.1-forge-for IC-0.4.0`。
- 单主干 Monorepo 统一构建：桌面 WebUI 与 Forge 1.20.1 WebView2 共享 `packages/webui/`，移除纯 Java 手绘编辑器，前端资源改为构建时动态打包。
- 游戏内 WebView2 在 2K 屏幕下把离屏光栅面积限制在 1080p 内，避免降采抖动；所有外部 `window.confirm` 改为应用内确认卡片，并补齐取消与关闭。
- AUI 宿主不可用时，聊天栏以中文告知原因并提示改用独立桌面版。

## 0.1.0

- 版本号来自 tag；本轮只做本地自测，分发与否不在本轮决定。

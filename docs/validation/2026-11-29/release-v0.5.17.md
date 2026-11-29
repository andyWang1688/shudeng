# v0.5.17 模拟器发布验收

- 助手指令修复已在前一轮本地构建中通过 27 项阅读 Agent 定向测试、核心包类型检查和真实 DeepSeek 回归。[助手指令模拟器验收](assistant-instructions.md)
- 最终 ZIP 从同一份修复源码和更新后的 Expo 版本配置构建。ZIP 解压、arm64 模拟器目标、严格验签、127 项 npm 许可与生产 Hermes 包核对通过。移动端类型检查和文档站构建通过。
- 将最终 ZIP 解压后覆盖安装到 Shudeng Small（iOS 26.5）。「关于书灯」显示版本 0.5.17（构建 30），已安装的主程序、Hermes 包和 Info.plist 与 ZIP 一致。安装前后书架的 8 本书、5 条标注和 39 条对话索引记录计数一致。

本轮发布包未重新请求模型。真实 DeepSeek 结果见前一轮本地构建的验收。分发范围为 Apple Silicon Mac 的 iOS 模拟器。[交付清单](../../../delivery/releases/v0.5.17/release-manifest.json)

# v0.5.18 模拟器发布验收

源码：`b89f0d7d39e640b69741d212c50ab53ac9d6c53a`。关联 [#59](https://github.com/andyWang1688/shudeng/issues/59)、[#61](https://github.com/andyWang1688/shudeng/issues/61)。同轮主要功能逐项操作见[功能验收](feature-walkthrough.md)；该文保留修复前的失败证据。

- 导入实测：iOS 26.5 上用最终 ZIP 的相同 Hermes 包运行隔离副本，通过系统选取器导入 19 字节的损坏 EPUB。弹窗显示「这份 EPUB 读不出来」，给出重新获取完整文件的建议；书架仍为 0 本。随后导入正常 EPUB，书架有 1 本，导入操作表无残留。
- 正式包实测：解压最终 ZIP，直接覆盖安装。关于页显示 0.5.18（构建 31），已安装的 JS 包和 Info.plist 与最后 ZIP 一致；应用数据计数前后均为 8 本书、5 条标注、39 条对话。
- 源码与构建：`pnpm test` 1,261 通过、9 跳过、0 失败，4 个包通过类型检查，文档站构建通过。使用 Xcode 27.2 复用固定构建目录；检查 ZIP 完整性、arm64 模拟器平台、严格签名、许可清单及 Hermes 哈希。

最终包未重新请求外部模型，联网同题的真实结果见[回归验收](functional-regression.md)。本版在模拟器发布，未安装到真机或提交商店。[交付清单](../../../delivery/releases/v0.5.18/release-manifest.json)

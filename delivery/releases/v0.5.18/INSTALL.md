# 安装书灯 v0.5.18（构建 31）

适用于 Apple Silicon Mac 和 Xcode 的 arm64 iOS 模拟器。已有书灯请直接覆盖安装，卸载会删除本机数据。此 ZIP 不适用于 iPhone、TestFlight 或 App Store。

1. 从[发布页](https://github.com/andyWang1688/shudeng/releases/tag/v0.5.18)下载 ZIP、SHA256SUMS.txt、release-manifest.json 和本说明，放在同一目录。
2. 在下载目录执行 `shasum -a 256 -c SHA256SUMS.txt`，确认所有文件通过。
3. 执行 `ditto -x -k Shudeng-v0.5.18-ios-simulator.zip .`。
4. 执行 `xcrun simctl install booted ./Shudeng.app`。
5. 执行 `xcrun simctl launch booted dev.shudeng.mobile`。

若有多个运行中的模拟器，把 booted 换成目标设备的 UDID。

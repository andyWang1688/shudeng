# 云端 iOS 构建与本机复测

书灯 iOS 编译、归档和打包只在 GitHub 托管 runner 执行。本机只下载、验包、安装和复测。直接运行 `scripts/build-ios-rn.sh` 会在创建或清理构建目录之前退出并提示 Actions。真机签名和安装等用户确认模拟器版本满意后另行安排。

## 在 GitHub 生成模拟器包

1. 把待测提交推到 GitHub，记下完整的 40 位 SHA。在 [iOS Simulator package](https://github.com/andyWang1688/shudeng/actions/workflows/ios-simulator.yml) 点 **Run workflow**，在 `commit_sha` 填入该 SHA。工作流版本从所选分支读取，留空时打包所选分支或标签的提交。合入前的试跑可选择 `andyWang1688/issue-69-cloud-ios`。
2. 等运行成功，记下运行编号 `RUN_ID`。产物名为 `Shudeng-ios-simulator-<SHA>`，保留 3 天。若旧提交的依赖锁与生成的 iOS 工程不兼容，安装步骤会报错。选用含相容锁文件的提交或对应版本的工作流。

CLI 等价命令如下。在合入前将 `main` 换成含工作流的试跑分支。

~~~sh
gh workflow run ios-simulator.yml --repo andyWang1688/shudeng --ref main -f commit_sha="$SHA"
~~~

## 下载、校验、安装和启动

同一台 Mac 的构建与验收合用一个名额。本机停用书灯 iOS 构建，验收也要先在项目群查占用，再用 `pgrep -x xcodebuild` 和 `xcrun simctl list devices booted` 辅助核对。发现别人在用就等空闲，避免中断其他会话。默认复用一台合适的模拟器，按 UDID 指定目标。需要多机型时逐台串行，结束只关闭本次启动且无需保留的设备。

在 Apple Silicon Mac 上，将 `SHA`、`RUN_ID` 和已启动的目标 `UDID` 填入下方变量。在子 shell 内使用本次专用目录，结束自动清理下载及解压文件。本机无需安装项目依赖或生成编译缓存。安装时直接覆盖，保留该模拟器中的书灯数据。

~~~sh
(
  set -e
  SHA='填入完整提交 SHA'
  RUN_ID='填入 Actions 运行编号'
  UDID='填入目标模拟器 UDID'
  task_dir=$(mktemp -d "${TMPDIR:-/tmp}/shudeng-ios.XXXXXXXX")
  trap 'cd / && rm -rf -- "$task_dir"' EXIT
  cd "$task_dir"
  gh run download "$RUN_ID" --repo andyWang1688/shudeng --name "Shudeng-ios-simulator-$SHA"
  shasum -a 256 -c SHA256SUMS.txt
  jq -e --arg sha "$SHA" '.source_commit == $sha' build-manifest.json
  ditto -x -k "Shudeng-ios-simulator-$SHA.zip" .
  xcrun simctl install "$UDID" ./Shudeng.app
  xcrun simctl launch "$UDID" "$(jq -er .bundle_id build-manifest.json)"
)
~~~

确认应用显示书架，按本次任务复测受影响功能。回报 Actions 运行链接、源码 SHA、构建及本机验收耗时、机型与 iOS 版本、通过和未验证的功能。若需要留交付包，单独保存 ZIP、清单、校验和与安装说明。

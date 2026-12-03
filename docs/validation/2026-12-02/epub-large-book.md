# EPUB 大书与超长章节验收

## 修复后：iOS 模拟器复测

用户确认本轮以 iOS 模拟器验收。环境为 Shudeng Small（iPhone SE 第三代，iOS 26.5）和 Xcode 27.2；以 0.5.18（31）的模拟器原生包和当前源码生成的 Hermes 包组成独立验收 App。继续使用下文的 49 章样书。

| 操作 | 结果 |
| --- | --- |
| 滚动模式打开 Birch bridge，添加书签 | 正文到 BIRCH P001，目录显示 Birch bridge「正在读」，SQLite 阅读进度和书签均记录 Birch bridge。 |
| 从后面的章节点击书签，再退出并重开 | 模拟器两次都回到 BIRCH P001，重开前后保存的 CFI 一致。 |
| 分页模式从 Chapter 31 点击 Birch bridge | 复测中 Birch bridge 标题和 BIRCH P001 出现在目标页，未出现定位超时。分页允许同页包含上一个子章节的末尾，进度和书签按该页起始原文归章。 |
| 从 Chapter 25 连续向前、反向滚动 | 49 秒内完成 28 次向前、20 次反向滑动。已保存的进度依次到 Chapter 48、Chapter 37。按每秒一次的宿主 RSS 采样，App 首值／峰值／末值为 182.8／221.3／191.1 MiB，WebKit WebContent 为 79.6／131.6／125.8 MiB。 |
| 同一样书补充浏览器检查 | 滚动模式三个子章节的进度、选文和书签标题均正确；书签及标注回跳、传入已保存位置后重开通过。 |

阅读器 71 项测试、阅读器与移动端类型检查、内联资源生成和 Hermes 打包均通过。模拟器上的实际选文与标注保存未验证。Instruments 的 Animation Hitches 与 Core Animation FPS 均不支持该模拟器，本轮没有有效帧率或长帧数；内存数值为这段模拟器操作的采样，不是长期上限。

## 修复前：问题复现

[#65](https://github.com/andyWang1688/shudeng/issues/65) 初验源码为 `cc90eee`。合成样书 `Issue 65 Reading Sample` 含 48 个普通章节及一个 877,266 字节的 XHTML 章节，内部有 Amber lantern、Birch bridge 和 Cedar notebook 三个目录项，每段带唯一编号，可核对回跳。超长章节超过 Foliate 的 512 KiB 分块门槛，Chrome 的阅读文档中已观测到分块占位。

| 验收项 | 实际结果 |
| --- | --- |
| 子章节标题 | Chrome 158 滚动模式从目录到三个子章节，正文分别显示对应标题。阅读进度、选文和书签返回的章节名均为样书书名。阅读进度也缺少目录项链接。当前源码在检测到分块占位时明确回退到书名。 |
| 书签和标注回跳 | Chrome 中从 Cedar notebook 回到 Birch bridge 的书签，两次捕获的 CFI 相同。标注跳回 BIRCH P001。重新打开阅读器并传入书签 CFI，回到 Birch bridge，原文位置的 CFI 与此前一致。本次使用阅读器消息接口，未覆盖移动端的持久化。 |
| iOS 分页目录跳转 | Shudeng Small 模拟器 iOS 26.5，已安装的书灯 0.5.18（31）。正常导入样书并显示三个子章节。点 Birch bridge 后出现「定位未能确认，请重试」，最终正文和样书的 SQLite 阅读进度落在 Chapter 25。该次操作未到目标子章节，原因未确定。 |
| iOS 滚动定位与重开 | 切换为滚动模式后，点同一目录项成功到 BIRCH P001。SQLite 的章节名仍是书名。添加书签并退回书架重开，仍显示 BIRCH P001，阅读进度 CFI 前后一致。向下滚动后，书签列表仍显示书名，点该书签回到 BIRCH P001。 |
| 真机峰值与帧耗时 | iPhone 14 Pro，iOS 27.2.1，书灯 0.5.18（31）已启动。Xcode 27.2 Instruments 走无线连接，三次探测均因掉线或等待设备超时未取得可用数据。真机持续滚动、快速正反跨章、App 与 WebKit 分进程峰值、帧耗时及重开均未验证。 |

`pnpm --filter @shudeng/reader-web test` 共 71 项通过，其中包含当时的书名回退行为。`pnpm --filter @shudeng/reader-web typecheck` 通过。

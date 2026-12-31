# Linux 实时桌面会话

v0.9.0 增加了一个插件级的 Skydive-style runtime。它把桌面截图和动作组织成 Agent-owned session，复用现有 Linux Desktop adapter。

## 工具

以下工具要求 `legacyTools: true`（默认值）。设置为 `false` 后，包含 `computer_session_wait` 在内的实时会话工具都不注册。`cua_run_code` 的程序变量与实时桌面会话各自独立，详见 [CUA 使用说明](cua.md)。

```text
computer_session_start(windowId, area, region?, trackChanges?)
  -> sessionId, frameId, snapshotId, image

computer_session_frame(sessionId, includeStats?, refresh?, waitFor?)
  -> newest frameId, snapshotId, image, optional stats

computer_session_action(sessionId, frameId, actions[], includeStats?, expect?)
  -> ordered action results + next frame

computer_session_stop(sessionId)
  -> stop acknowledgement
```

## 局部观察和变化范围

`niri_capture` 和 `computer_session_start` 接受可选的 `region`，例如 `{"x":40,"y":30,"width":300,"height":160}`。四个数均为相对 `area` 左上角的整数逻辑坐标和尺寸。区域必须完整落入可见的窗口或输出。会话内保持该区域，窗口缩小时越界会使观测失效。输入坐标使用返回图像左上角为原点的存储像素，插件负责缩放和加上偏移。Portal 仍需选择显示器，裁剪只限制返回的图片范围。

启动会话时传 `trackChanges: true`，`changedRegions` 给出相对上一次成功观测的变化提示，以存储图像的像素表示。原生路径使用 4×4 分块摘要，首次观测、基线不可用和其他后端有变化时报告整个图像。新复制的相同画面返回空数组。读取缓存时沿用该帧原有提示。该信息用于定位关注区域，不参与输入授权。默认关闭以节省计算。

## 条件等待和动作结果

`niri_observe` 可传 `waitFor` 等待窗口并只返回匹配报告。`computer_session_frame` 可传 `waitFor` 等待下列任一条件。`computer_session_action` 可传 `expect` 在输入完成后检查一次结果，轮询不会重复执行输入。也可设置 `sessionWaitTool: true` 注册独立工具 `computer_session_wait` 并传 `condition`，仅窗口等待可省略 `sessionId`。

| 条件 | 参数和含义 |
| --- | --- |
| `windowVisible` | 至少提供 `windowId`、`appId`、`title` 之一，可加 `focused`。仅匹配允许列表内当前可见的窗口，唯一匹配才返回 ID |
| `elementVisible` | 提供控件 `role` 或 `name`，按 AT-SPI 精确匹配，同时要求 VISIBLE 和 SHOWING。需要已开启无障碍且会话有对应窗口。通用 Wayland 和 Portal 需单独调用 `niri_accessibility` |
| `changed` | 图像摘要或窗口指纹发生变化，动作期望以输入前为基准 |
| `stable` | 连续采样的画面和窗口指纹不变，`stableMs` 默认 300，范围 50 至 10000 毫秒 |

```json
{"waitFor":{"kind":"windowVisible","appId":"org.example.Editor","timeoutMs":3000}}
```

每个条件均可设 `timeoutMs`（50 至 20000，默认 3000）和 `intervalMs`（50 至 2000，默认 150）。间隔期间释放队列。`wait` 或 `verification` 报告 `matched`、`timedOut`、`attempts` 和 `elapsedMs`。树遍历触及上限时标明 `truncated`。超时或中断后先重新观察，勿重放已确认的动作。只有仍有效的帧才会附带图像和快照。停止会话、卸载或调用方取消都会中断等待。

## 不变量

- 每个 session 绑定创建它的 Agent，其他 Agent 的调用会被拒绝。
- 每个动作批次必须提交当前 frameId。旧 frame 会被拒绝，避免模型对过期画面点击。
- 一个批次最多 16 个动作，严格按顺序执行。某一步失败后，后续动作不会执行。
- 每个动作后重新采集。批次成功后返回完整图像和新的 `frameId`，即使画面不变也会换号。动作中断后先观察最新状态，避免重复执行已经发出的输入。
- 会话空闲 30 秒后自动停止采集、释放名额并撤销当前快照。读取帧和执行动作会续期，后台刷新不会续期。主动停止和卸载也会取消正在进行的采集。
- `computer_session_action` 与旧 `niri_input` 一样受 `readOnly` 和 snapshot 校验保护。

## 批量输入

`computer_session_action` 在派发前检查整批参数（包括拖拽终点、滚动量和文本限制）。执行中失败时错误带 `progress`：`failedStep`、`total`、`dispatched` 和 `phase`（`preflight`、`dispatch`、`refresh`）。失败后旧帧不可重放；用 `computer_session_frame` 的 `refresh: true` 取得新帧后再决定下一步。`includeStats` 返回 `intermediateFrames` 和最后一次 `lastBatchFailure`。批量动作的中间帧只做一次性校验，不保存为附件。

从 v0.14.0 起，原生 `screencopy` 的批次中间帧会等待真实复制完成，核对布局、方向和就绪状态，省去摘要计算与 PNG 编码。每步仍重查身份、焦点和几何，按原附件的存储尺寸解释坐标。`grim`、X11 和 Portal 仍完整采集。内部确认不能作为截图返回。

## 后台刷新与帧有效性

`FrameStream` 初始刷新间隔为 500 毫秒。默认配置下连续 3 次、6 次刷新画面不变，间隔分别延长至 1 秒、2 秒。画面变动或操作完成后，下一次间隔缩短到 250 毫秒。`liveAdaptiveRefresh: false` 固定使用初始间隔。实际帧率还取决于采集和排队耗时。

实时采集、普通桌面工具和官方 CUA 共用串行队列。队列忙时跳过本轮刷新并计入 `droppedFrames`。执行动作批次期间暂停定时刷新，批次结束后恢复。

niri 合并 20 毫秒内的通知。窗口会话按目标筛选窗口开关和布局更新，整屏会话接收所有窗口的相关更新。焦点或工作区切换会唤醒全部会话。时间戳、键盘布局、投屏和截图通知不触发刷新。默认配置下，事件触发的后台刷新距上次尝试结束至少 125 毫秒。收到相关提示后，前台操作可立即复查。设 `niriEvents: false` 可只用定时刷新。

| 情况 | 调用方看到的结果 |
| --- | --- |
| 跳过刷新或帧龄达到 `liveMaxFrameAgeMs`（默认 1500 毫秒） | 读帧或提交动作时同步复查。若内容或窗口改变，保留新帧并拒绝旧动作。若复查出错，撤销旧快照。 |
| 后台刷新时图像和窗口指纹均未变化，原快照仍有效 | 保留 `frameId`，更新 `snapshotId` 和 `capturedAt`。相同 PNG 字节可复用本会话上一张附件，仍会重新采集和校验窗口。 |
| 原生后台探测等待变化超过 50 毫秒 | 保留原 `frameId`、`snapshotId` 和 `capturedAt`。不延长输入有效期，也不立即重采。连续 3 次超时后在下一次计划刷新时直接复制。 |
| 图像、窗口身份、焦点或几何变化，或快照被其他操作消耗 | 旧帧不能继续操作。通过 `computer_session_frame` 取得当前帧。 |
| 采集失败或输入可能只完成一部分 | 撤销旧快照。读取帧会报告错误，下一次采集成功后返回新帧号。 |
| Portal 授权撤销、切换或权限变化 | 后台不会再次申请授权。停止旧会话，显式启动新会话并在系统对话框中重新选择。 |

`frameId` 供 `computer_session_action` 使用。一次性 `snapshotId` 在每次成功取得观测帧时更换。多屏缩放及旋转继续由 `frameFor` 和 `mapPoint` 将存储图片上的像素映射到显示器逻辑坐标。

从 0.15.0 起，原生前台刷新和成功输入后的采集始终复制新画面。相同窗口指纹和原始摘要允许当前会话复用上次的图像附件。成功输入后的 `frameId` 和 `snapshotId` 都会更换。其他工具已消费的快照、采集失败、布局或身份变化都会使旧引用失效。正常的 CUA 截图仍返回完整 PNG，内部输入校验只需确认帧已完成。

从 0.17.0 起，原生采集的共享内存缓冲只有在收到合成器释放确认后才会复用；最多保留当前映射和一个备用映射，合计不超过 128 MiB，失败、布局变化、超时和关闭会释放其余映射。键盘仍默认使用 `wtype`；显式设置 `waylandKeyboard: persistent` 后，短可打印 ASCII 文本、按键和快捷键通过常驻输入助手准备并派发，中文、长文本、自定义命令或不支持的按键在派发前回退。派发失败不会重放已发送的按键。

从 0.18.0 起，KDE/KWin 适配只在 `kdeWindows: true` 且门户选屏已授权后启用。KWin 窗口帧绑定到所属门户会话标识、当前桌面/活动和显示器几何；切换选屏、窗口关闭/遮挡/移动、桌面或活动切换、焦点变化、授权撤销或其他 Agent 重新选屏都会使旧快照与旧帧失效。每次截图和输入前都会重新查询 KWin；无法确认的显示器、遮挡窗口或状态只保留整屏行为。后台刷新不会重新打开门户授权对话框。

默认最多同时保留 8 个会话，每个 Agent 最多 4 个。每个 Agent 每分钟最多启动 10 个会话、完成 120 个动作批次。

## 性能统计

在 `computer_session_frame` 或 `computer_session_action` 请求中传入 `includeStats: true`。`data.stats` 只统计当前 Agent 的当前会话。省略时沿用原有结果结构。帧耗时以最近一次成功取得的可见帧为准，单位为毫秒。超时探测和中间帧不覆盖这些耗时。批次字段取最后一次执行的批次，其余计数从会话开始累加。

| 字段 | 含义 |
| --- | --- |
| `frames`、`intermediateFrames`、`droppedFrames`、`actions` | 成功采集数（含批量中间帧）、其中不保存为附件的中间帧数、繁忙跳过的定时刷新数和已派发的动作数 |
| `frameAgeMs`、`lastCaptureMs` | 最新帧从采集开始到读帧的时间、最近一次成功采集的耗时，单位为毫秒 |
| `queueWaitMs`、`intervalMs` | 本次读帧等候队列的时间和当前刷新间隔，单位为毫秒 |
| `batchMs`、`batchQueueMs` | 最近一批从进入执行到完成或失败的耗时，以及执行前的排队耗时。两者相加可得到包括排队在内的批次时间 |
| `batchDispatchMs`、`batchRefreshMs` | 批次中的输入校验及派发总耗时、过期复查和各步采集总耗时 |
| `batchSize`、`batchDispatched`、`batchStatus` | 计划步数、已确认派发数和完成状态 `completed` 或 `failed`。刷新失败后重新观察可读取失败统计 |
| `attachmentSaves` | 本会话向附件库提交图像的次数，复用旧附件时不计入 |
| `captureMs`、`encodeMs` | 原生助手的采集及摘要计算耗时、PNG 编码耗时。未编码时 `encodeMs` 为 0。`grim` 等路径未提供的值为 `null` |
| `ipcMs`、`attachmentMs` | 帧前后两次窗口状态查询与指纹校验的合计耗时（含兼容路径）、附件保存耗时。复用附件时保存耗时为 0 |
| `ipcRequests`、`screencopyRequests` | 实际发起的 niri 状态查询请求和原生采集助手请求数，包含批次操作和后台刷新 |
| `bufferReuses`、`skippedEncodes` | 复用已释放的共享内存缓冲区次数、成功复制后因画面相同或中间校验而省去的 PNG 编码次数 |
| `idleProbes`、`eventWakeups` | 等待变化超时次数、合并后由事件触发且未因队列繁忙跳过的后台刷新次数。超时不计为新帧 |
| `inputWorkerStarts` | 由本会话触发的常驻输入助手启动尝试次数。复用之前已启动的进程时可以为 0 |
| `keyboardDispatches`、`wtypeStarts` | 本会话通过虚拟键盘成功确认派发的次数、调用 `wtype` 的次数。准备阶段回退但未派发时会计入 `fallbackCount`，不会增加 `keyboardDispatches` |
| `fallbackCount` | niri IPC 转命令行、原生采集转 `grim`、输入助手启动失败转单次调用的次数。显式选择兼容路径和退避期间直接走兼容路径均不重复计数 |
| `transport.capture`、`transport.inventory` | 最近一次成功采集的图像路径和状态查询路径，例如 `screencopy` 和 `ipc` |
| `lastBatchFailure` | 最近一次失败批次的可恢复进度（`failedStep`、`total`、`dispatched`、`phase`） |

## 当前范围

这版实现了 Linux 侧 runtime。它包含持续最新帧、动作批处理、取消和 Agent 隔离，模型仍然通过 DSH 工具循环决定下一步。

## 宿主层能力边界

插件不修改 DSH Agent loop 核心，也不注入 Web UI。以下能力需要宿主扩展点，本版只在 Linux runtime 侧提供接口与文档：

- 语音输入：由宿主语音输入能力提供文字输入，再调用 `computer_session_action`。
- 连续 Agent loop：插件暴露持续 latest frame 与 `frameId`，宿主循环需自己决定何时调用 `computer_session_frame/action`。
- Web UI 屏幕标注：需要宿主 client UI 插件读取 `computer_session_action` 返回的帧元数据并渲染。

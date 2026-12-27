# Linux 实时桌面会话

v0.9.0 增加了一个插件级的 Skydive-style runtime。它把桌面截图和动作组织成 Agent-owned session，复用现有 Linux Desktop adapter。

## 工具

```text
computer_session_start(windowId, area)
  -> sessionId, frameId, snapshotId, image

computer_session_frame(sessionId, includeStats?)
  -> newest frameId, snapshotId, image, optional stats

computer_session_action(sessionId, frameId, actions[])
  -> ordered action results + next frame

computer_session_stop(sessionId)
  -> stop acknowledgement
```

## 不变量

- 每个 session 绑定创建它的 Agent，其他 Agent 的调用会被拒绝。
- 每个动作批次必须提交当前 frameId。旧 frame 会被拒绝，避免模型对过期画面点击。
- 一个批次最多 16 个动作，严格按顺序执行。某一步失败后，后续动作不会执行。
- 每个动作后重新截图并生成新的 `frameId`，即使输入没有改变画面也会换号。动作中断后先观察最新状态，避免重复执行已经发出的输入。
- 会话空闲 30 秒后自动停止采集、释放名额并撤销当前快照。读取帧和执行动作会续期，后台刷新不会续期。主动停止和卸载也会取消正在进行的采集。
- `computer_session_action` 与旧 `niri_input` 一样受 `readOnly` 和 snapshot 校验保护。

## 批量输入（v0.13.0）

`computer_session_action` 在派发前检查整批参数（包括拖拽终点、滚动量和文本限制）。执行中失败时错误带 `progress`：`failedStep`、`total`、`dispatched` 和 `phase`（`preflight`、`dispatch`、`refresh`）。失败后旧帧不可重放；用 `computer_session_frame` 的 `refresh: true` 取得新帧后再决定下一步。`includeStats` 返回 `intermediateFrames` 和最后一次 `lastBatchFailure`。批量动作的中间帧只做一次性校验，不保存为附件。

## 后台刷新与帧有效性（v0.12.0）

`FrameStream` 初始刷新间隔为 500 毫秒。默认配置下连续 3 次、6 次刷新画面不变，间隔分别延长至 1 秒、2 秒。画面变动或操作完成后，下一次间隔缩短到 250 毫秒。`liveAdaptiveRefresh: false` 固定使用初始间隔。实际帧率还取决于采集和排队耗时。

实时采集、普通桌面工具和官方 CUA 共用串行队列。队列忙时跳过本轮刷新并计入 `droppedFrames`。执行动作批次期间暂停定时刷新，批次结束后恢复。

| 情况 | 调用方看到的结果 |
| --- | --- |
| 跳过刷新或帧龄达到 `liveMaxFrameAgeMs`（默认 1500 毫秒） | 读帧或提交动作时同步复查。若内容或窗口改变，保留新帧并拒绝旧动作。若复查出错，撤销旧快照。 |
| 后台刷新时图像和窗口指纹均未变化，原快照仍有效 | 保留 `frameId`，更新 `snapshotId` 和 `capturedAt`。相同 PNG 字节可复用本会话上一张附件，仍会重新采集和校验窗口。 |
| 图像、窗口身份、焦点或几何变化，或快照被其他操作消耗 | 旧帧不能继续操作。通过 `computer_session_frame` 取得当前帧。 |
| 采集失败或输入可能只完成一部分 | 撤销旧快照。读取帧会报告错误，下一次采集成功后返回新帧号。 |
| Portal 授权撤销、切换或权限变化 | 后台不会再次申请授权。停止旧会话，显式启动新会话并在系统对话框中重新选择。 |

`frameId` 供 `computer_session_action` 使用。一次性 `snapshotId` 在每次刷新时都会更换。多屏缩放及旋转继续由 `frameFor` 和 `mapPoint` 将存储图片上的像素映射到显示器逻辑坐标。

默认最多同时保留 8 个会话，每个 Agent 最多 4 个。每个 Agent 每分钟最多启动 10 个会话、完成 120 个动作批次。

## 性能统计

在 `computer_session_frame` 请求中传入 `includeStats: true`。返回的 `data.stats` 只属于当前 Agent。省略时沿用原有结果结构。

| 字段 | 含义 |
| --- | --- |
| `frames`、`intermediateFrames`、`droppedFrames`、`actions` | 成功采集数（含批量中间帧）、其中不保存为附件的中间帧数、繁忙跳过的定时刷新数和已派发的动作数 |
| `frameAgeMs`、`lastCaptureMs` | 最新帧从采集开始到读帧的时间、最近一次成功采集的耗时，单位为毫秒 |
| `queueWaitMs`、`intervalMs` | 本次读帧等候队列的时间和当前刷新间隔，单位为毫秒 |
| `attachmentSaves` | 本会话向附件库提交图像的次数，复用旧附件时不计入 |
| `transport.capture`、`transport.inventory` | 最近一次成功采集的图像路径和状态查询路径，例如 `screencopy` 和 `ipc` |
| `lastBatchFailure` | 最近一次失败批次的可恢复进度（`failedStep`、`total`、`dispatched`、`phase`） |

## 当前范围

这版实现了 Linux 侧 runtime。它包含持续最新帧、动作批处理、取消和 Agent 隔离，模型仍然通过 DSH 工具循环决定下一步。

## 宿主层能力边界

插件不修改 DSH Agent loop 核心，也不注入 Web UI。以下能力需要宿主扩展点，本版只在 Linux runtime 侧提供接口与文档：

- 语音输入：由宿主语音输入能力提供文字输入，再调用 `computer_session_action`。
- 连续 Agent loop：插件暴露持续 latest frame 与 `frameId`，宿主循环需自己决定何时调用 `computer_session_frame/action`。
- Web UI 屏幕标注：需要宿主 client UI 插件读取 `computer_session_action` 返回的帧元数据并渲染。

# 官方 CUA 适配

v0.8 在 DSH `0.3.0-rc.4` 及更高版本上接入 `@deepseek-ai/dsh-cua`。

## 两层接口

插件同时保留两种接口。

- `niri_*` 是 v0.7 及更早版本的兼容工具。它们直接暴露观察、截图、窗口动作、输入和 AT-SPI 操作。
- `cua` 是官方对象模型。DSH 负责应用授权、Agent 归属、系统输入策略、操作日志和 `cua_run_code`。Linux provider 负责把对象操作映射到当前桌面适配器。

```text
cua.listApps()
  -> Linux app identity
cua.getApp(appId)
  -> app.getWindows()
  -> window.getScreenshot()
  -> window.getAccessibilityTree()
  -> window.click() / typeText() / pressKey() / scroll() / drag()
```

## Linux 映射

- v0.12.0 起，官方 CUA 宿主已把模型图像上的坐标换算成窗口逻辑坐标。插件按窗口尺寸进行边界检查并加上窗口偏移，覆盖点击、移动、滚动和拖动的起终点。普通 `niri_input` 仍按存储图片尺寸换算。
- CUA 输入前仍采集并复查窗口身份、焦点和几何，内部快照只记录所需的尺寸和状态。该步骤不向附件库重复提交图像。
- niri、Sway、Hyprland 使用已有窗口层和原生 Wayland 输入。
- 通用 Wayland 使用 foreign-toplevel。缺少窗口矩形时，请用 `niri_capture` 显式指定 `area: output`。官方 CUA 窗口截图不会自动扩大到整个屏幕。
- X11 使用 EWMH/RandR、XTest 和 ImageMagick `import`。
- Portal 使用 ScreenCast/RemoteDesktop 和 PipeWire。第一次屏幕或输入请求由系统弹出授权。
- KDE Plasma Wayland 显式使用 `kdeWindows: true` 并完成门户选屏后，CUA 的 `listWindows` 能看到当前桌面中完整位于所选显示器的 KWin 窗口；窗口截图的 `pixelWidth`/`pixelHeight` 取实际 PNG 像素，`bounds` 仍使用逻辑窗口坐标。窗口级 CUA 输入要求目标聚焦且无遮挡；`sendKeyEvent` 和 `toggleMouse` 在该 KDE 窗口模式下会拒绝，以免绕过窗口绑定使用全局 AT-SPI 事件。AT-SPI 目标选择与动作仍沿用既有的 `accessibilityTargets` 路径。
- AT-SPI 元素操作仍复用 Linux helper。generic Wayland 没有 PID 时使用唯一的 PID/标题目标列表。

## 兼容和生命周期

官方 CUA provider 只有在 DSH 提供 `agents`、PTC runtime、User Questions 和官方 CUA 服务时才加载。旧 DSH 环境仍只加载 `niri_*` 工具。每个 Agent 的 CUA channel 独立，窗口和截图句柄不会跨 Agent 共享。Agent 关闭、取消、Portal 撤销或桌面连接断开时，provider 释放持有的桌面资源。

从 v0.11.2 起，CUA 请求与原生工具、实时帧刷新共用桌面队列。取消信号覆盖排队和执行阶段。`readOnly` 开启时可以读取无障碍树，`setValue`、`selectText`、`sendKeyEvent` 和 `toggleMouse` 等写操作会被拒绝。关闭 `accessibility` 也会停用这些辅助操作。

v0.8 的包目标是 DSH `0.3.0-rc.4` 版本线。v0.7.x 保留给只需要旧工具接口的 DSH 环境。

## 当前限制

官方 CUA Linux adapter 覆盖应用发现、窗口发现、截图、窗口激活、文本、按键、指针、滚动、拖拽，以及 AT-SPI 树上的 `listActions`、`invoke`、`performAction`、`setValue`、`selectText`、`sendKeyEvent`、`toggleMouse`。`getState` 返回的树文本带元素 ID（`e1`、`e2`…），元素操作会重新校验节点身份。

- `setValue` 优先使用 EditableText.set_text_contents，其次使用 Value.set_current_value。
- `selectText` 需要在节点文本中唯一匹配；可传 prefix/suffix 上下文，支持 selectionType=text、cursor_before、cursor_after。
- `sendKeyEvent` 与 `toggleMouse` 通过 AT-SPI 合成键盘/鼠标事件；toggleMouse 使用窗口中心点，要求无障碍总线可用。

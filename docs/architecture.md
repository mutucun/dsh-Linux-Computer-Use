# 结构

模型工具 → 共享后端 → 桌面接缝 → 显示服务器实现。新增显示服务器时只需实现接缝，不必改动工具层。

```
tools.ts            六个原生工具、四个实时会话工具和结果投影
   │
backend.ts          快照能力、输入校验、串行队列、附件存储
   │
desktop.ts          Desktop 接缝：initialize / state / windowAction
   │                capture / pointer / type / key / tree / activate
   ├─ desktops/wayland.ts    screencopy / grim 截图 + wlr 虚拟指针 + wtype 键盘
   │      ├─ desktops/screencopy.ts ↔ helper/screencopy.py ↔ wl_shm
   │      └─ windows/       niri IPC ｜ swaymsg ｜ hyprctl ｜ foreign-toplevel
   ├─ desktops/portal.ts     xdg-desktop-portal + PipeWire + GStreamer
   │      └─ windows/kwin.ts ↔ helper/kwin.py (kdeWindows opt-in)
   └─ desktops/x11.ts        XTest 输入 + import 截图 + EWMH 窗口树
```

## 为什么这样切

- **接缝在「桌面」这一层**，不是「合成器」。Wayland 与 X11 的截图、输入、窗口模型完全不同，若只把窗口枚举抽象出来，X11 仍需在共享代码里加分支。
- **Wayland 内部再分窗口层**。三个合成器的截图与输入是同一套 wlroots 协议，只有窗口枚举与语义动作不同，因此 `WindowLayer` 是第二级接缝。
- **通用 Wayland 只承诺协议提供的能力**。foreign-toplevel 没有窗口矩形，generic 适配器返回输出目标，窗口级截图降级为 `area: output`；协议身份不唯一时拒绝聚焦，不按枚举顺序猜窗口。
- **门户是带授权状态的桌面适配器**。ScreenCast 与 RemoteDesktop 会话只属于发起 Agent，系统撤销、EOF、PipeWire EOS 和空闲超时都会关闭会话。
- **KDE/KWin 窗口层绑定到门户授权**。仅在 `kdeWindows: true` 且用户选定显示器后查询当前桌面窗口；清单、焦点、截图和输入都重新核对所属会话与显示器，无法确认时只保留整屏。KWin 适配复用 Portal 的原生区域裁剪和逐次指纹校验，不缓存窗口状态用于授权。
- **共享后端保留不变量**：快照单次使用、输入前重新观察、只读开关、串行化与取消。这些与显示服务器无关，不该被复制到每个实现里。

## 新增一个显示服务器

1. 在 `src/desktops/` 新增实现，满足 `Desktop`。
2. 在 `src/index.ts` 选择它（Wayland 走合成器/协议探测，X11 可探测 `DISPLAY`，桌面门户走桌面环境或显式配置）。
3. 补夹具测试覆盖坐标换算与动作参数，再在真实会话里跑验收。
4. 在 `docs/testing.md` 记录实测结果，未验证前不要对外声明支持。

## 坐标约定

`DesktopState` 里的输出与窗口矩形一律是**逻辑坐标**：niri 直接给逻辑值；Sway 的 `rect` 是布局坐标；Hyprland 的 `monitors` 给的是模式分辨率，必须除以 `scale`。截图像素到逻辑坐标的换算由 `state.ts` 的 `frameFor` / `mapPoint` 统一完成，各实现不得自行换算。

## 连接与采集生命周期

- [niri IPC](https://niri-wm.github.io/niri/IPC.html) 每次按顺序请求 `Windows`、`Workspaces` 和 `Outputs`。复用连接，每轮重新取值；连续失败或超时后按上限退避，完整成功读取后清零。事件流只发出刷新提示，不承载状态或输入授权。只有读请求允许回退到 CLI，窗口动作仍通过已有的受限助手派发一次。
- [wlr-screencopy](https://wayland.app/protocols/wlr-screencopy-unstable-v1) 按需复制下一帧。常驻助手复用 Wayland 连接和已释放的 `wl_shm` 缓冲区。普通截图仍返回 PNG 长度头和二进制帧。助手空闲 30 秒后关闭。
- 原生实时帧在编码前核对原始摘要。只有本会话的窗口指纹、请求摘要和有效快照都匹配时才能复用附件。切换采集区域后先做普通复制。`copy_with_damage` 超时会释放在途缓冲区并返回 `idle`，本轮不产生快照。连续 3 次超时后，下一轮做普通复制。
- 批次中间步骤只接收与请求尺寸匹配的 `guard` 确认。助手须收到帧就绪事件并检查格式、方向和尺寸。后端再次检查窗口指纹，保留用户实际看到的图像尺寸用于映射坐标。最后一步仍采集完整图像。
- 常驻 Wayland 输入助手只在 `probe` 声明支持时使用，复用一个私有连接；启动失败在发送前回退一次型助手，任何已发送的输入都不重放。实时刷新沿用桌面队列，停止会话会撤销该会话的快照。

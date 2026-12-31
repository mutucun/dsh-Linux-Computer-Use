# Configuration reference

These settings belong to the `computer-use-archlinux` Cordis entry. `readOnly` can update live when the profile loader supports it. Reload the entry after changing desktop paths or other deployment settings.

| Field | Default | Meaning |
| --- | --- | --- |
| `readOnly` | `true` | Reject focus/layout changes and all input; observations remain available |
| `legacyTools` | `true` | Register the Linux `niri_*` and `computer_session_*` tools. Set to `false` and restart to omit all of them, including `computer_session_wait`. |
| `desktop` | `auto` | `auto`, `wayland` or `x11`; explicit `x11` avoids Wayland detection |
| `display` | `$DISPLAY` | X11 display name |
| `compositor` | `auto` | `auto` detects niri, Sway, Hyprland, a desktop portal or generic Wayland; also accepts `generic` and `portal` |
| `niriCommand` / `swayCommand` / `hyprctlCommand` | `niri` / `swaymsg` / `hyprctl` | Compositor IPC clients; PATH names or absolute paths, never shell fragments |
| `niriIpc` | `true` | Reuse a read-only niri socket. A custom `niriCommand` or `false` selects CLI reads. |
| `niriEvents` | `true` | Filter layout and window events by target. Coalesce rapid changes. Focus and workspace changes wake all sessions. Set `false` for timer-only refresh. |
| `waylandCapture` | `auto` | `auto` tries a persistent Wayland worker. `grim` forces the CLI. `screencopy` requires native capture. |
| `waylandKeyboard` | `wtype` | `wtype` keeps command-line typing. `persistent` opts into the private input worker's virtual keyboard for short printable ASCII text, keys and shortcuts when `zwp_virtual_keyboard_manager_v1` and the worker are available. Non-ASCII or long text, a custom `wtypeCommand` and unsupported keys fall back before dispatch. |
| `keyboardSettleMs` | `150` | Delay after installing a virtual keyboard keymap before its first key event. A larger value is passed to `wtype` as `-s`. |
| `grimCommand` / `wtypeCommand` | `grim` / `wtype` | Native Wayland capture and default keyboard tools |
| `xdotoolCommand` / `xpropCommand` / `xrandrCommand` / `importCommand` | `xdotool` / `xprop` / `xrandr` / `import` | X11 inventory, input and capture commands |
| `pythonCommand` | `auto` | `auto` tries the managed environment, then `python3`, then provisions once. Any other value is used as written and must already import the helper dependencies |
| `autoProvision` | `true` | Allow `auto` to create the managed virtual environment and install `python-wayland==1.0.0` |
| `dataDir` | `$XDG_DATA_HOME/dsh-linux-computer-use` | Directory holding `venv/`; falls back to `~/.local/share` |
| `pipIndexUrl` | unset | `--index-url` for the provisioning `pip install`, for a mirror |
| `provisionTimeoutMs` | `180000` | Budget for creating the environment and installing the dependency |
| `socketPath` | `NIRI_SOCKET` | Absolute niri IPC socket path |
| `waylandDisplay` | `WAYLAND_DISPLAY` | Wayland socket name or absolute path |
| `runtimeDir` | `XDG_RUNTIME_DIR` | Absolute directory for the chosen Wayland session |
| `dbusAddress` | `DBUS_SESSION_BUS_ADDRESS` | Matching session bus for AT-SPI; not the accessibility bus itself |
| `portalTimeoutMs` / `portalIdleMs` | `90000` / `120000` | Consent and idle session budgets |
| `kdeWindows` | `false` | Opt into KDE/KWin window inventory, focus and window-level capture after portal consent on KDE Plasma Wayland. Ambiguous or unsafe conditions keep monitor-only behavior. |
| `allowOutputInput` | `false` | Allow generic Wayland output targets to receive input; portal input always requires consent |
| `accessibility` | `true` | Enable AT-SPI tools; `false` avoids the GI dependency but still exposes explicit unavailable-tool errors |
| `allowedAppIds` | `[]` | Exact app IDs allowed for window selection; empty means all, not a pixel/input sandbox |
| `commandTimeoutMs` | `15000` | Startup and complete queued-call deadline, including queue wait |
| `terminationGraceMs` | `1000` | Grace before the managed subprocess runtime escalates termination |
| `maxOutputBytes` | `1048576` | Per-command stdout/stderr retention; truncated stdout rejects |
| `maxImageBytes` | `16777216` | PNG file size limit before attachment normalization |
| `maxSnapshots` | `16` | In-memory observation capabilities; oldest evicted first |
| `snapshotTtlMs` | `30000` | Capability lifetime from observation completion |
| `liveMaxFrameAgeMs` | `1500` | Maximum live observation age before a fresh check, 50–30000 ms. A missed refresh also triggers a check. |
| `sessionWaitTool` | `false` | Register `computer_session_wait` for bounded read-only checks when `legacyTools` is enabled. The other Linux tools still accept `waitFor` or `expect` independently of this switch. |
| `liveAdaptiveRefresh` | `true` | Slow down on unchanged frames and speed up after changes. Set `false` to keep the 500 ms interval. Active reads and actions reset the timer; intermediate batch frames are not saved as attachments. |
| `maxPendingCalls` | `32` | Running plus queued calls; overflow rejects |
| `maxTreeNodes` | `256` | Bounded accessibility traversal; result reports truncation |
| `maxTreeDepth` | `12` | Maximum accessibility path depth |
| `maxTextLength` | `16384` | Typed text length and per-node accessible-name limit |

The plugin reserves the shared `computerUse` slot and creates an isolated **local** subprocess provider. A profile's SSH subprocess provider never receives desktop commands. Commands receive scrubbed environment variables through Harness; text and helper requests travel over stdin, not a shell command line. Startup verifies compositor socket ownership, protocol versions and niri IPC version output. Missing external executables fail when first invoked.

Window inventory and semantic actions come from the selected layer: niri IPC, `swaymsg`, `hyprctl`, the generic foreign-toplevel protocols, EWMH/X11, or the desktop portal. Generic Wayland can list and focus through `wlr-foreign-toplevel-management`, or list read-only windows through `ext-foreign-toplevel-list`; it uses output capture when window geometry is unavailable. Portal capture and input are user-mediated and persist only for the selected monitor session.

Before any desktop command, startup resolves an interpreter that can import `wayland` (and GI when accessibility is enabled). With `pythonCommand: auto`, a failure creates `venv/` with `--system-site-packages` so distribution GI stays visible, installs the pinned dependency, and probes again; later starts reuse it. Provisioning is the only step that writes to the machine or uses the network, and it reports the failing command rather than continuing with a partially prepared environment.

The native Wayland worker uses `python-wayland` and `pycairo` in the selected Python environment. It accepts `Normal` and `Flipped180` outputs with integer logical extents. The latter is a vertical flip, used by nested niri. Region requests keep their logical coordinates. The encoder combines the output flip with the frame's `Y_INVERT` flag.

`auto` uses `grim -s 1` for custom `grimCommand` settings, other transforms or fractional logical extents. If the worker is unavailable, it falls back to `grim` for 30 seconds before retrying. Cancellation, identity changes, invalid payloads and size violations fail the current request. The native worker keeps at most two shared-memory mappings within a 128 MiB total budget, and reuses a mapping only after its `wl_buffer.release`; `maxImageBytes` also applies to the PNG. X11 uses ImageMagick `import`. Portal screenshots use PipeWire and GStreamer.

`waylandKeyboard: persistent` enables a fixed US XKB keymap in the private input worker for short printable ASCII text (up to 256 characters), named keys and shortcuts. The worker waits `keyboardSettleMs` once when installing the keymap and rechecks compositor identity on every dispatch. Preparation is separate from dispatch; if the keymap, focus or read-only state cannot be verified, the request keeps the `wtype` path only before any key is sent. After a key event is dispatched, a failure fails the call and is never retried. The default `wtype` mode and custom `wtypeCommand` settings are unchanged.

The plugin rechecks window geometry and focus for input. Ordinary tools use stored-image pixels. The official CUA host converts to window units before native dispatch. Output-local logical coordinates are inverse-transformed before virtual-pointer input.

Native live capture compares the raw frame digest before encoding. Only the same session can reuse its valid attachment. Shared-memory buffers are reused after release. An idle `copy_with_damage` probe leaves the previous timestamp and snapshot unchanged. After three consecutive timeouts the next scheduled refresh copies normally. A stale foreground read, explicit refresh or missed tick requires a fresh copy. Intermediate batch steps wait for a validated frame and skip PNG encoding. The final step always returns an image.

Portal pointer and keyboard notifications use the D-Bus `(oa{sv}iu)` argument signature.

The plugin loads CUA in a child context with `agents` and `userQuestions`. Hosts with `@deepseek-ai/dsh-tool-cua` control exposure through the Agent preset. Select `exposedTool: cua` for individual calls or `exposedTool: cua_run_code` for persistent programs in that preset. A preset without the entry gets neither. The plugin does not install it globally. Older CUA hosts with a shared `ptcRuntime` retain direct calls. With no official CUA services, disabling `legacyTools` produces a startup error. To restore the Linux tools, set `legacyTools: true` and reload the entry. `readOnly` applies to both interfaces.

CUA accessibility reads respect `maxTreeNodes` and `maxTreeDepth`. A new read for the same application replaces the current tree. Re-read after any input, control write, expiry or eviction. Double-clicks send two left clicks, each with a hold of 0–5000 ms. Two-axis scrolling sends the vertical component first. If the second step fails, check state before deciding what to do next.

With `kdeWindows: true` on KDE Plasma Wayland, the portal helper runs a short-lived KWin script only after the user has selected a monitor in the portal dialog. It reports windows on the current virtual desktop and activity that fit entirely within the selected monitor, their focus and geometry, and the cursor position. The selected monitor's geometry and the KWin output must match in logical coordinates; when the origin is absent it is accepted only if KWin has one unambiguous matching screen. KWin window frames are owner-scoped and follow the normal snapshot, focus, read-only and portal-revocation checks. Covered or partly off-screen windows are not captured or sent input; ambiguous geometry, other screens/desktops/activities, or a failed KWin query leave only the shared monitor. `allowedAppIds` prevents portal sharing. CUA `sendKeyEvent` and `toggleMouse` use global AT-SPI events and are refused while this KDE window mode is enabled; complete click, key, text and drag operations remain available.

When KWin exposes `excludeFromCapture`, the window list omits flagged windows and their transient descendants. They still count as obstructions. Older KWin versions may omit this property. Explicit monitor sharing remains subject to the compositor's own masking rules.

The first window crop and any crop after an observed change of target, focus, geometry, occlusion, desktop or activity wait up to about one second for a new sample. Its presentation time in GStreamer pipeline running time must follow the target check. The helper rechecks the target after waiting. A stationary, continuously verified target can reuse an idle frame. A missing or unusable timestamp, an idle stream after a switch, or a revoked grant can prevent a crop. A failed window request never returns a monitor image. Re-observe the target after a redraw and explicitly select the monitor again if the portal session ended. Never replay an acknowledged action to force a refresh.

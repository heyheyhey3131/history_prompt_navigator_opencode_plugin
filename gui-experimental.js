// Prompt Navigator — Psychoscript window half (OpenCode Desktop ≥ 2.6, Rune).
// A Codex/Antigravity-style rail of dots beside the conversation that jumps to a past prompt.
// Uses the host Timeline service (turn list + native scroll-to-message) instead of DOM scraping.

const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const { createPaneWorker } = require("./pane-worker")

// 0.8x scaled hit box and vertical spacing constants (originally 22 / 20 / 14 / 4 / 6 / 6).
const RAIL_W = 18
const RAIL_EDGE = 6
const HEADER_H = 48
const HEADER_ACTIONS_Y = 10
const TOP_CLEAR = HEADER_H + 12
const COMPOSER_CLEAR = 164
const DEFAULT_VIEWPORT_H = 720
const RAIL_PAD_Y = 5
const DOT_HIT_H = 16
const COMPACT_HIT_H = 11
const DOT_GAP = 3
const HOVER_RADIUS = 5
const TRACK_W = 2
const TRACK_LEFT = Math.floor((RAIL_W - TRACK_W) / 2)
const MAX_PREVIEW = 200
const PROBE_INTERVAL_SECS = 0.05

const moduleFile = typeof module !== "undefined" && module.filename ? String(module.filename) : ""
const pluginDir = /[\\/]/.test(moduleFile)
  ? moduleFile.replace(/[\\/][^\\/]+$/, "")
  : ""

function truncate(text, n) {
  const s = String(text || "").replace(/\s+/g, " ").trim()
  if (s.length <= n) return s
  return s.slice(0, Math.max(0, n - 1)) + "…"
}

function normalizeSide(value) {
  return value === "left" ? "left" : "right"
}

module.exports = plugin.defineWindow((ctx) => {
  const Timeline = ctx.GetService("Timeline")
  const Sessions = ctx.GetService("Sessions")
  const Store = ctx.GetService("Store")
  const Layout = ctx.GetService("Layout")
  const App = ctx.GetService("App")

  let Process = null
  try {
    Process = ctx.GetService("Process")
  } catch {
    Process = null
  }
  let Dialog = null
  try {
    Dialog = ctx.GetService("Dialog")
  } catch {
    Dialog = null
  }

  const enabled = Store.Value("enabled", true)
  const side = Store.Value("side", "right")
  const log = (a, b, c) => console.log("[prompt-nav-rail]", a, b === undefined ? "" : b, c === undefined ? "" : c)

  const canMeasurePane = App && App.Platform === "windows" && Process != null && pluginDir.length > 0
  const paneWorker = canMeasurePane
    ? createPaneWorker(Process, { program: pluginDir + "/pane-probe.exe", args: ["--worker"] })
    : null

  let viewportW = 0
  let viewportH = 0
  let measuredPaneW = 0
  let measuredPaneH = 0
  let measuredInsetEnd = 10
  let windowVisible = true
  let disposed = false
  let polling = false
  let pollTimer = null
  let refreshQueued = false
  let lastDiagKey = ""

  log("setup, contract=" + ctx.contract + ", canMeasurePane=" + canMeasurePane)

  const prompts = (sessionId) => {
    try {
      const turns = (sessionId ? Timeline.Turns(sessionId) : Timeline.Turns()) || []
      return turns.filter((t) => t && t.role === "user" && t.messageId)
    } catch (e) {
      log("Turns failed", String(e))
      return []
    }
  }

  const routed = () => {
    try {
      return Sessions.Routed()
    } catch {
      return null
    }
  }

  const jump = (messageId, sessionId) => {
    const session = sessionId ? null : routed()
    const targetSessionId = sessionId || (session && session.id)
    if (!targetSessionId || !messageId) return
    try {
      const ok = Timeline.ScrollToMessage(targetSessionId, messageId, { highlight: true })
      log("jump", messageId, "->", ok)
    } catch (e) {
      log("jump failed", String(e))
    }
  }

  const step = (delta) => {
    const list = prompts()
    if (!list.length) return false
    const active = Timeline.ActiveMessage()
    let index = list.findIndex((t) => t.messageId === active)
    if (index < 0) index = delta > 0 ? -1 : list.length
    const next = Math.max(0, Math.min(list.length - 1, index + delta))
    const target = list[next]
    if (!target) return false
    jump(target.messageId)
    return true
  }

  const dot = (view, turn, index, activeId, hitH, sessionId, tipSide) => {
    const isActive = turn.messageId === activeId
    const size = isActive ? 10 : 7
    const fill = isActive
      ? (view.dark ? "#eceff3" : "#1f2937")
      : (view.dark ? "#8a8f98" : "#9aa0a8")
    return ui.tooltip({ key: "tip-" + turn.messageId, side: tipSide, align: "center", gap: 10 }, [
      ui.box({
        key: turn.messageId,
        w: RAIL_W,
        h: hitH,
        center: true,
        radius: HOVER_RADIUS,
        hover: "surface-hover",
        cursor: "pointer",
        role: "button",
        label: "提示词 " + (index + 1),
        onPress: () => jump(turn.messageId, sessionId),
      }, [
        ui.box({
          w: size,
          h: size,
          radius: size / 2,
          fill,
        }),
      ]),
      ui.col({ maxW: 260, gap: 2 }, [
        ui.text("提示词 " + (index + 1), { size: 11, weight: 600 }),
        ui.text(truncate(turn.text, MAX_PREVIEW) || "…", { size: 12, wrap: true }),
      ]),
    ])
  }

  const layoutMetrics = (count) => {
    const paneH = measuredPaneH > 0 ? measuredPaneH : (viewportH > 0 ? viewportH : DEFAULT_VIEWPORT_H)
    const bottomBound = Math.max(TOP_CLEAR + 64, paneH - COMPOSER_CLEAR)
    const bandH = Math.max(64, bottomBound - TOP_CLEAR)

    let hitH = DOT_HIT_H
    let gap = DOT_GAP
    let naturalH = RAIL_PAD_Y * 2 + count * hitH + Math.max(0, count - 1) * gap
    if (naturalH > bandH && count > 1) {
      const stepH = Math.max(COMPACT_HIT_H, Math.floor((bandH - RAIL_PAD_Y * 2) / count))
      hitH = Math.min(DOT_HIT_H, stepH)
      gap = Math.max(0, stepH - hitH)
      naturalH = RAIL_PAD_Y * 2 + count * hitH + Math.max(0, count - 1) * gap
    }

    const needsScroll = naturalH > bandH
    const railH = Math.min(naturalH, bandH)
    const topInPane = TOP_CLEAR + Math.floor((bandH - railH) / 2)
    const railTop = Math.max(TOP_CLEAR - HEADER_ACTIONS_Y, topInPane - HEADER_ACTIONS_Y)
    return { paneH, bandH, hitH, gap, needsScroll, railH, railTop }
  }

  // Computes `pin.right` relative to `header-actions` (whose right edge sits at `panel-body.right - insetEnd`).
  // On `"right"`, anchors directly to the conversation pane's trailing edge with zero external probing.
  // On `"left"`, converts the live UIA-measured conversation-header width into the exact offset to
  // `panel-body.left + RAIL_EDGE`, automatically following left sidebar drags/collapse and right
  // side-panel resizes; falls back cleanly to right edge if unmeasured.
  const resolveHorizontalPlacement = (wantedSide) => {
    if (wantedSide === "left" && measuredPaneW > RAIL_W + RAIL_EDGE * 2 + measuredInsetEnd) {
      const leftPinRight = Math.max(
        RAIL_EDGE,
        Math.round(measuredPaneW - measuredInsetEnd - RAIL_EDGE - RAIL_W),
      )
      return { placedSide: "left", pinRight: leftPinRight, tipSide: "right" }
    }
    return { placedSide: "right", pinRight: RAIL_EDGE, tipSide: "left" }
  }

  const slot = ctx.AddSlot({
    id: "rail",
    at: "session.header",
    order: 30,
    render: (view, props) => {
      if (!enabled.Get()) return null
      if (Layout.Narrow()) return null
      if (props && props.active === false) return null
      const sessionId = props && props.sessionId ? props.sessionId : null
      const list = prompts(sessionId)
      if (!list.length) return null

      const active = Timeline.ActiveMessage()
      const wantedSide = normalizeSide(side.Get())
      const place = resolveHorizontalPlacement(wantedSide)
      const m = layoutMetrics(list.length)
      const diagKey = [
        sessionId || "",
        props && props.compact ? 1 : 0,
        wantedSide,
        place.placedSide,
        place.pinRight,
        Math.round(measuredPaneW),
        m.paneH,
        m.railTop,
        m.railH,
        list.length,
      ].join("|")
      if (diagKey !== lastDiagKey) {
        lastDiagKey = diagKey
        log("session.header layout", JSON.stringify({
          props: props || {},
          wantedSide,
          placedSide: place.placedSide,
          pinRight: place.pinRight,
          paneW: Math.round(measuredPaneW),
          paneH: m.paneH,
          railTop: m.railTop,
          railH: m.railH,
          count: list.length,
        }))
      }

      const trackFill = view.dark ? "#8a8f984d" : "#6b72804d"
      const trackInsetY = RAIL_PAD_Y + Math.floor(m.hitH / 2)
      const dots = ui.col(
        {
          key: "prompt-rail-dots",
          w: "full",
          h: "full",
          py: RAIL_PAD_Y,
          gap: m.gap,
          align: "center",
          justify: m.needsScroll ? "start" : "center",
          scrollY: m.needsScroll,
        },
        list.map((turn, index) => dot(view, turn, index, active, m.hitH, sessionId, place.tipSide)),
      )

      return ui.box({
        key: "prompt-rail",
        role: "group",
        label: "提示词导航",
        pin: { right: place.pinRight, top: m.railTop },
        w: RAIL_W,
        h: m.railH,
      }, [
        list.length > 1 && !m.needsScroll
          ? ui.box({
              key: "prompt-rail-track",
              pin: { left: TRACK_LEFT, top: trackInsetY, bottom: trackInsetY },
              w: TRACK_W,
              radius: 1,
              fill: trackFill,
            })
          : null,
        dots,
      ])
    },
  })

  // Invisible 1pt scale ruler in window.overlay ONLY while left-side UIA measurement is active,
  // so Windows DPI + OpenCode zoom scale is measured with exact precision.
  const scaleSlot = ctx.AddSlot({
    id: "scale-probe",
    at: "window.overlay",
    order: 999,
    render: () => {
      if (!canMeasurePane || !enabled.Get() || normalizeSide(side.Get()) !== "left") return null
      if (Layout.Narrow()) return null
      return ui.box({
        key: "prompt-nav-scale",
        role: "group",
        pin: { left: 0, top: 0 },
        w: 800,
        h: 1,
      })
    },
  })

  const refresh = () => {
    try { slot.Refresh() } catch {}
    try { scaleSlot.Refresh() } catch {}
    try { settingsPage.Refresh() } catch {}
  }

  const scheduleRefresh = () => {
    if (disposed || refreshQueued) return
    refreshQueued = true
    const run = () => {
      refreshQueued = false
      if (!disposed) refresh()
    }
    if (typeof task !== "undefined" && task && typeof task.defer === "function") {
      task.defer(run)
    } else {
      setTimeout(run, 16)
    }
  }

  const shouldProbeLeft = () => {
    return !disposed
      && paneWorker != null
      && windowVisible
      && enabled.Get()
      && normalizeSide(side.Get()) === "left"
      && !Layout.Narrow()
  }

  const cancelPollTimer = () => {
    if (pollTimer != null) {
      try { task.cancel(pollTimer) } catch {}
      pollTimer = null
    }
  }

  const scheduleNextPoll = () => {
    if (!shouldProbeLeft() || pollTimer != null) return
    if (typeof task !== "undefined" && task && typeof task.delay === "function") {
      pollTimer = task.delay(PROBE_INTERVAL_SECS, () => {
        pollTimer = null
        void runPanePoll()
      })
    }
  }

  const applyPaneMeasurement = (res) => {
    const nextW = typeof res.paneW === "number" && res.paneW > 120 && res.paneW < 100000 ? res.paneW : 0
    const nextH = typeof res.paneH === "number" && res.paneH > 120 && res.paneH < 100000 ? Math.round(res.paneH) : 0
    const nextInset = typeof res.insetEnd === "number" && res.insetEnd >= 0 && res.insetEnd <= 40 ? res.insetEnd : 10
    const changed =
      (nextW > 0 && Math.abs(nextW - measuredPaneW) >= 1) ||
      (nextH > 0 && Math.abs(nextH - measuredPaneH) >= 4) ||
      nextInset !== measuredInsetEnd
    if (nextW > 0) measuredPaneW = nextW
    if (nextH > 0) measuredPaneH = nextH
    measuredInsetEnd = nextInset
    return changed
  }

  async function runPanePoll() {
    if (!shouldProbeLeft() || polling) return
    if (Dialog && typeof Dialog.AnyOpen === "function" && Dialog.AnyOpen()) {
      scheduleNextPoll()
      return
    }
    polling = true
    try {
      const res = await paneWorker.query(viewportW)
      if (!shouldProbeLeft() || !res || res.error) return
      if (applyPaneMeasurement(res)) scheduleRefresh()
    } catch {
      /* ignore transient UIA query errors */
    } finally {
      polling = false
      scheduleNextPoll()
    }
  }

  const syncPaneProbe = () => {
    cancelPollTimer()
    if (!shouldProbeLeft()) {
      if (paneWorker) paneWorker.stop()
      return
    }
    if (typeof task !== "undefined" && task && typeof task.defer === "function") {
      task.defer(() => { void runPanePoll() })
    } else {
      void runPanePoll()
    }
  }

  // Zero-footprint observer slot: returns null so it takes no layout space, while feeding live
  // viewport height (`props.height`) into vertical rail centering and triggering pane re-probes on resize.
  // Note: `props.width` here is the full window (`zoom`) width, not conversation pane width, so
  // horizontal left-edge conversion uses the live conversation-header width measured by `pane-probe.exe`.
  ctx.AddSlot({
    id: "viewport-probe",
    at: "window.bottom",
    order: 999,
    render: (_view, props) => {
      const w = props && typeof props.width === "number" && props.width > 0 && props.width < 100000
        ? Math.round(props.width)
        : 0
      const h = props && typeof props.height === "number" && props.height > 0 && props.height < 100000
        ? Math.round(props.height)
        : 0
      let resized = false
      if (w > 0 && Math.abs(w - viewportW) >= 4) {
        viewportW = w
        resized = true
      }
      if (h > 0 && Math.abs(h - viewportH) >= 4) {
        viewportH = h
        resized = true
      }
      if (resized) {
        scheduleRefresh()
        if (shouldProbeLeft()) syncPaneProbe()
      }
      return null
    },
  })

  // Dedicated Settings page in the left Settings navigation list (alongside Providers / Models / Plugins).
  const settingsPage = ctx.AddSettingsPage({
    id: "prompt-nav-rail",
    title: "Prompt Navigator",
    description: "配置会话提示词导航轨道的显示状态与停靠位置。",
    icon: "outline-dots",
    entries: [
      {
        id: "prompt-nav-enabled",
        title: "显示提示词导航轨道",
        description: "在会话对话区边缘显示垂直圆点轨道，点击可跳转到历史提示词。",
        keywords: "prompt nav rail timeline dots 提示词 导航 轨道 显示 隐藏",
      },
      {
        id: "prompt-nav-side",
        title: "轨道停靠位置",
        description: "选择将导航轨道显示在对话区左侧或右侧。",
        keywords: "prompt nav rail side left right 左侧 右侧 位置 停靠",
      },
    ],
    render: () => {
      const isEnabled = enabled.Get()
      const currentSide = normalizeSide(side.Get())
      const sideDesc = currentSide === "left"
        ? (canMeasurePane
            ? "停靠在对话区左缘（会话列表右侧），随左侧栏宽度拖拽自动跟随，预览提示向右展开。"
            : "当前平台不支持左侧面板宽度探测，已自动回退到对话区右缘。")
        : "停靠在对话区右缘（避开右侧滚动条），随左右侧栏宽度自动跟随，预览提示向左展开。"

      return ui.settingsList({ key: "prompt-nav-settings-list", title: "导航轨道" }, [
        ui.settingsRow(
          {
            id: "prompt-nav-enabled",
            title: "显示提示词导航轨道",
            description: "在会话对话区边缘显示垂直圆点轨道，悬停预览并点击跳转历史提示词。",
          },
          ui.switch({
            key: "prompt-nav-enabled-switch",
            label: "显示提示词导航轨道",
            checked: isEnabled,
            onChange: (ev) => {
              enabled.Set(ev && ev.checked === true)
              syncPaneProbe()
              refresh()
            },
          }),
        ),
        ui.settingsRow(
          {
            id: "prompt-nav-side",
            title: "轨道停靠位置",
            description: sideDesc,
          },
          ui.select({
            key: "prompt-nav-side-select",
            label: "轨道停靠位置",
            value: currentSide,
            disabled: !isEnabled,
            options: [
              { value: "left", label: "对话区左侧" },
              { value: "right", label: "对话区右侧" },
            ],
            onChange: (ev) => {
              const next = ev && ev.value === "left" ? "left" : ev && ev.value === "right" ? "right" : null
              if (!next) return
              side.Set(next)
              syncPaneProbe()
              refresh()
            },
          }),
        ),
      ])
    },
  })

  Timeline.Changed.Connect(refresh)
  Timeline.ActiveMessageChanged.Connect(refresh)
  Sessions.RoutedChanged.Connect(() => {
    refresh()
    if (shouldProbeLeft()) syncPaneProbe()
  })
  enabled.Changed.Connect(() => {
    syncPaneProbe()
    refresh()
  })
  side.Changed.Connect(() => {
    syncPaneProbe()
    refresh()
  })
  if (App && App.VisibilityChanged) {
    App.VisibilityChanged.Connect((visible) => {
      windowVisible = visible !== false
      syncPaneProbe()
    })
  }
  if (ctx.Disposing) {
    ctx.Disposing.Connect(() => {
      disposed = true
      cancelPollTimer()
      if (paneWorker) paneWorker.dispose()
    })
  }

  ctx.AddCommand({
    id: "prev",
    title: "上一条提示词",
    section: "navigation",
    bind: "mod+alt+[",
    enabled: () => prompts().length > 0,
    run: () => (step(-1) ? undefined : false),
  })
  ctx.AddCommand({
    id: "next",
    title: "下一条提示词",
    section: "navigation",
    bind: "mod+alt+]",
    enabled: () => prompts().length > 0,
    run: () => (step(1) ? undefined : false),
  })
  ctx.AddCommand({
    id: "last",
    title: "跳到最后一条提示词",
    section: "navigation",
    bind: "mod+alt+end",
    enabled: () => prompts().length > 0,
    run: () => {
      const list = prompts()
      const last = list[list.length - 1]
      if (!last) return false
      jump(last.messageId)
    },
  })
  ctx.AddCommand({
    id: "toggle",
    title: "显示/隐藏提示词导航轨道",
    section: "navigation",
    bind: "mod+alt+.",
    run: () => {
      enabled.Set(!enabled.Get())
      syncPaneProbe()
      refresh()
    },
  })
  ctx.AddCommand({
    id: "toggle-side",
    title: "切换提示词导航轨道左右位置",
    section: "navigation",
    run: () => {
      side.Set(normalizeSide(side.Get()) === "left" ? "right" : "left")
      syncPaneProbe()
      refresh()
    },
  })

  // Live 30ms measurements from the native STA probe keep the rail moving even while Rune delays
  // JS fallback timers during sidebar drags or Review open/close animations. Older signal-only
  // probes are still accepted and simply trigger an immediate request here.
  if (paneWorker && typeof paneWorker.onBounds === "function") {
    paneWorker.onBounds((res) => {
      if (!shouldProbeLeft() || !res || res.error) return
      if (typeof res.paneW === "number") {
        // Backward-compatible with probes that include a direct measurement in the event.
        if (applyPaneMeasurement(res)) scheduleRefresh()
        return
      }
      cancelPollTimer()
      void runPanePoll()
    })
  }

  syncPaneProbe()
  log("ready")
})

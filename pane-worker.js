// Persistent stdin/stdout JSON-line wrapper for the read-only Windows UIA pane probe.
// Used only on Windows while the rail is docked on the conversation pane's left edge.

function createPaneWorker(Process, launch) {
  let handle = null
  let connections = []
  let sequence = 0
  let disposed = false
  let chain = Promise.resolve()
  let outputBuffer = ""
  const pending = new Map()

  function stop() {
    if (!handle) return
    const current = handle
    handle = null
    for (let i = 0; i < connections.length; i++) {
      try { connections[i].Disconnect() } catch {}
    }
    connections = []
    try {
      if (current.Running()) {
        current.Write("exit\n", false)
        current.Kill()
      }
    } catch {}
    pending.forEach((req) => {
      try { task.cancel(req.timer) } catch {}
      req.resolve({ error: "worker stopped" })
    })
    pending.clear()
  }

  function start(stdin) {
    stop()
    outputBuffer = ""
    const next = Process.Spawn({
      program: launch.program,
      args: launch.args,
      // Deliver the first request as spawn stdin. Writing immediately after Spawn is racy on
      // Rune and can fail with a closed stdin even though the native process is still starting.
      stdin,
      keepStdin: true,
    })
    handle = next
    connections = [
      next.Output.Connect((stream, text) => {
        // Ignore queued output from a process generation that has already been replaced.
        if (handle !== next || stream !== "stdout") return
        outputBuffer += String(text || "")
        let nl
        while ((nl = outputBuffer.indexOf("\n")) >= 0) {
          const raw = outputBuffer.slice(0, nl).trim()
          outputBuffer = outputBuffer.slice(nl + 1)
          if (!raw.startsWith("{")) continue
          let parsed
          try {
            parsed = JSON.parse(raw)
          } catch {
            continue
          }
          // The native STA worker already samples at 30ms and emits only actual geometry changes.
          // Forward directly: adding a JS timer here would reintroduce animation-time lag.
          if (parsed && parsed.event === "bounds") {
            if (boundsCallback) boundsCallback(parsed)
            continue
          }
          const id = Number(parsed.id)
          const req = pending.get(id)
          if (!req) continue
          pending.delete(id)
          try { task.cancel(req.timer) } catch {}
          req.resolve(parsed)
        }
      }),
      next.Exited.Connect(() => {
        // A late exit notification from an old process must not tear down its replacement.
        if (handle !== next) return
        handle = null
        for (let i = 0; i < connections.length; i++) {
          try { connections[i].Disconnect() } catch {}
        }
        connections = []
        pending.forEach((req) => {
          try { task.cancel(req.timer) } catch {}
          req.resolve({ error: "worker exited" })
        })
        pending.clear()
      }),
    ]
  }

  let boundsCallback = null

  async function request(hintWinW) {
    if (disposed) return null
    const id = ++sequence
    const payload = hintWinW && hintWinW > 100 ? (String(id) + " " + String(Math.round(hintWinW)) + "\n") : (String(id) + "\n")
    try {
      return await new Promise((resolve) => {
        const timer = task.delay(5, () => {
          if (!pending.has(id)) return
          pending.delete(id)
          // A UIA call can occasionally block while Desktop is remounting a panel. Never leave
          // subsequent queries queued on that stuck process: restart it on the next request.
          stop()
          resolve({ error: "worker timeout" })
        })
        pending.set(id, { resolve, timer })
        if (!handle || !handle.Running()) {
          start(payload)
        } else if (!handle.Write(payload, false)) {
          pending.delete(id)
          try { task.cancel(timer) } catch {}
          stop()
          // The following poll respawns with its request passed as Spawn.stdin.
          resolve({ error: "worker stdin closed" })
        }
      })
    } catch (e) {
      stop()
      return { error: String(e && e.message ? e.message : e) }
    }
  }

  return {
    query(hintWinW) {
      const next = chain.then(() => request(hintWinW))
      chain = next.catch(() => null)
      return next
    },
    onBounds(callback) {
      boundsCallback = callback
    },
    stop,
    dispose() {
      if (disposed) return
      disposed = true
      boundsCallback = null
      stop()
    },
  }
}

module.exports = { createPaneWorker }

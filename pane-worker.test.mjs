import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import vm from "node:vm"

const workerSource = readFileSync(new URL("./pane-worker.js", import.meta.url), "utf8")
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function loadWorker(timeScale = 1) {
  const task = {
    delay(seconds, callback) {
      const timer = setTimeout(callback, Math.max(0, seconds * 1000 * timeScale))
      return timer
    },
    cancel(timer) {
      clearTimeout(timer)
    },
  }
  const module = { exports: {} }
  const context = vm.createContext({ module, exports: module.exports, task, console, setTimeout, clearTimeout })
  vm.runInContext(workerSource, context, { filename: "pane-worker.js" })
  return module.exports.createPaneWorker
}

class FakeSignal {
  constructor() {
    this.listeners = []
  }

  Connect(callback) {
    this.listeners.push(callback)
    return {
      Disconnect: () => {
        this.listeners = this.listeners.filter((item) => item !== callback)
      },
    }
  }

  Emit(...args) {
    for (const callback of [...this.listeners]) callback(...args)
  }
}

function fakeProcess(respond) {
  const handles = []
  return {
    handles,
    Spawn(options) {
      const handle = {
        Output: new FakeSignal(),
        Exited: new FakeSignal(),
        running: true,
        writes: [],
        measurements: [],
        acceptWrites: true,
        Running() {
          return this.running
        },
        Write(payload) {
          this.writes.push(payload)
          if (!this.acceptWrites) return false
          if (payload === "exit\n") return true
          const response = respond(this, payload)
          if (response) {
            queueMicrotask(() => this.Output.Emit("stdout", JSON.stringify(response) + "\n"))
          }
          return true
        },
        Kill() {
          this.running = false
        },
      }
      handles.push(handle)
      if (options && options.stdin) {
        const response = respond(handle, options.stdin)
        if (response) queueMicrotask(() => handle.Output.Emit("stdout", JSON.stringify(response) + "\n"))
      }
      return handle
    },
  }
}

function respondWithMeasurements(handle, payload) {
  const id = Number(String(payload).trim().split(/\s+/)[0])
  const paneW = handle.measurements.length > 0 ? handle.measurements.shift() : 900
  return { id, paneW, paneH: 840, insetEnd: 10 }
}

test("native bounds measurements are forwarded directly without breaking query responses", async (t) => {
  const createPaneWorker = loadWorker()
  const Process = fakeProcess((handle, payload) => respondWithMeasurements(handle, payload))
  const worker = createPaneWorker(Process, { program: "probe.exe", args: ["--worker"] })
  t.after(() => worker.dispose())

  const initial = await worker.query(1600)
  assert.equal(initial.paneW, 900)
  const handle = Process.handles[0]
  assert.equal(handle.writes.length, 0, "initial request must be delivered through Spawn.stdin")
  const events = []
  worker.onBounds((event) => events.push(event))

  for (let i = 0; i < 8; i++) handle.Output.Emit("stdout", '{"event":"bounds"}\n')
  assert.equal(events.length, 8)
  assert.equal(events[0].event, "bounds")

  const queried = await worker.query(1600)
  assert.equal(queried.id, 2)
  assert.equal(queried.paneW, 900)
})

test("Review close/open bounds keep measurements and rail placement tracking", async (t) => {
  const createPaneWorker = loadWorker()
  const Process = fakeProcess((handle, payload) => respondWithMeasurements(handle, payload))
  const worker = createPaneWorker(Process, { program: "probe.exe", args: ["--worker"] })
  t.after(() => worker.dispose())

  await worker.query(1600)
  const handle = Process.handles[0]
  const measured = []
  const pending = []
  worker.onBounds(() => {
    pending.push(worker.query(1600).then((res) => {
      measured.push(res.paneW)
    }))
  })

  // Widths observed during the real Review-panel close/open animation, in logical pixels.
  const widths = [1381.67, 1100, 900, 671.67, 900, 1100, 1381.67]
  for (const width of widths) {
    handle.measurements = [width]
    handle.Output.Emit("stdout", '{"event":"bounds"}\n')
    await wait(45)
  }
  await Promise.all(pending)

  assert.deepEqual(measured, widths)
  const pinRight = measured.map((paneW) => Math.round(paneW - 10 - 6 - 18))
  assert.deepEqual(pinRight, widths.map((paneW) => Math.round(paneW - 34)))
  assert.equal(pinRight.at(-1), pinRight[0])
  assert.ok(Process.handles[0].Running())
})

test("a closed stdin is retried through Spawn.stdin on the following poll", async (t) => {
  const createPaneWorker = loadWorker()
  const Process = fakeProcess((handle, payload) => respondWithMeasurements(handle, payload))
  const worker = createPaneWorker(Process, { program: "probe.exe", args: ["--worker"] })
  t.after(() => worker.dispose())

  const initial = await worker.query(1536)
  assert.equal(initial.paneW, 900)
  const stale = Process.handles[0]
  stale.acceptWrites = false

  const failed = await worker.query(1536)
  assert.equal(failed.error, "worker stdin closed")
  assert.equal(stale.Running(), false)

  const recovered = await worker.query(1536)
  assert.equal(recovered.error, undefined)
  assert.equal(recovered.id, 3)
  assert.equal(Process.handles.length, 2)
  assert.equal(Process.handles[1].writes.length, 0)
})

test("a timed-out probe is replaced and stale process events cannot break recovery", async (t) => {
  const createPaneWorker = loadWorker(0.005) // 5s worker timeout -> 25ms in this test.
  let responsive = false
  const Process = fakeProcess((handle, payload) => responsive ? respondWithMeasurements(handle, payload) : null)
  const worker = createPaneWorker(Process, { program: "probe.exe", args: ["--worker"] })
  t.after(() => worker.dispose())

  const timedOut = await worker.query(1600)
  assert.equal(timedOut.error, "worker timeout")
  assert.equal(Process.handles.length, 1)
  assert.equal(Process.handles[0].Running(), false)
  const stale = Process.handles[0]

  responsive = true
  const recovered = await worker.query(1600)
  assert.equal(recovered.error, undefined)
  assert.equal(recovered.id, 2)
  assert.equal(Process.handles.length, 2)
  const current = Process.handles[1]

  stale.Output.Emit("stdout", '{"id":3,"paneW":1}\n')
  stale.Exited.Emit(1)
  assert.equal(current.Output.listeners.length, 1)
  assert.equal(current.Exited.listeners.length, 1)

  current.Output.Emit("stderr", '{"id":3,"paneW":1}\n')
  const next = await worker.query(1600)
  assert.equal(next.id, 3)
  assert.equal(next.paneW, 900)
  assert.equal(Process.handles.length, 2)
})

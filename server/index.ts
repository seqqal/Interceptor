/**
 * EDITH Browser Bridge
 *
 * Runs in two modes depending on how it is launched:
 *
 * ┌─────────────────────────────────────────────────────────────────────────┐
 * │ NATIVE MESSAGING MODE  (Chrome spawns this binary automatically)        │
 * │                                                                         │
 * │  1. Check if the standalone server is already running (/health probe)   │
 * │  2. If not → spawn self with --standalone (detached, survives Chrome)   │
 * │  3. Wait up to 5 s for it to answer GET /health                         │
 * │  4. Send { type:"pong" } back to Chrome (extension reads this as OK)    │
 * │  5. Keep reading stdin (Chrome native-messaging keepalive)              │
 * │  6. Exit when stdin closes — the standalone server keeps running        │
 * └─────────────────────────────────────────────────────────────────────────┘
 *
 * ┌─────────────────────────────────────────────────────────────────────────┐
 * │ STANDALONE MODE  (bun run server  OR  --standalone flag)                │
 * │                                                                         │
 * │  • Elysia HTTP REST API on :3000  (Swagger UI at /swagger)             │
 * │  • WebSocket server on :19222  (extension connects here)               │
 * └─────────────────────────────────────────────────────────────────────────┘
 *
 * Setup (one-time):  bash scripts/install-bridge.sh   (or .bat on Windows)
 * After setup:       loading the extension in Chrome is the only step needed.
 */

import { Elysia, t } from "elysia"
import { swagger } from "@elysiajs/swagger"
import { appendFileSync, writeFileSync, existsSync, readFileSync } from "node:fs"
import { spawn } from "node:child_process"

// ── Config ────────────────────────────────────────────────────────────────────
const WS_PORT   = parseInt(process.env.EDITH_WS_PORT   || "19222")
const HTTP_PORT = parseInt(process.env.EDITH_HTTP_PORT || "3000")
const IS_WIN    = process.platform === "win32"
const TEMP      = IS_WIN ? (process.env.TEMP || "C:\\Temp") : "/tmp"
const PID_PATH  = `${TEMP}${IS_WIN ? "\\" : "/"}edith-bridge.pid`
const LOG_PATH  = process.env.EDITH_LOG_PATH ||
  `${TEMP}${IS_WIN ? "\\" : "/"}edith-bridge.log`
const REQUEST_TIMEOUT_MS = 60_000
const WS_QUEUE_CAP = 50
const STANDALONE = process.argv.includes("--standalone")

// ── Logger ────────────────────────────────────────────────────────────────────
function log(msg: string) {
  const line = `[${new Date().toISOString()}] ${msg}\n`
  try { appendFileSync(LOG_PATH, line) } catch { /**/ }
  console.log(msg)
}

// ── Native messaging mode ─────────────────────────────────────────────────────
// Chrome spawns this binary when the extension calls connectNative("com.edith.bridge").
// This bootstrap function:
//   1. Checks if a standalone server is already running
//   2. If not → spawns one (detached, survives Chrome closing)
//   3. Waits for it to be healthy
//   4. Notifies Chrome (sends pong) so the extension knows the WS server is ready
//   5. Keeps reading stdin until Chrome disconnects, then exits

if (!STANDALONE) {
  runNativeMessagingMode()
}

async function isServerRunning(): Promise<boolean> {
  try {
    const res = await fetch(`http://localhost:${HTTP_PORT}/health`, { signal: AbortSignal.timeout(1000) })
    return res.ok
  } catch { return false }
}

async function waitForServer(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await isServerRunning()) return true
    await Bun.sleep(200)
  }
  return false
}

function spawnStandaloneServer(): void {
  // When compiled (bun build --compile), execPath IS the binary → just add --standalone.
  // When running in dev mode (bun run server/index.ts), execPath is bun → pass script path too.
  const isBunDev = /bun(?:\.exe)?$/i.test(process.execPath) && process.argv[1]
  const command  = process.execPath
  const args     = isBunDev ? [process.argv[1], "--standalone"] : ["--standalone"]
  log(`spawning standalone server: ${command} ${args.join(" ")}`)
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore" })
    child.unref()
  } catch (err) {
    log(`spawn failed: ${(err as Error).message}`)
  }
}

// Write framed native-messaging message to stdout (Chrome protocol)
function nmWrite(msg: unknown): void {
  try {
    const encoded = Buffer.from(JSON.stringify(msg), "utf-8")
    const header  = Buffer.alloc(4)
    header.writeUInt32LE(encoded.byteLength, 0)
    process.stdout.write(Buffer.concat([header, encoded]))
  } catch { /**/ }
}

async function runNativeMessagingMode(): Promise<never> {
  log("native messaging mode — checking if standalone server is running")

  const alreadyUp = await isServerRunning()
  if (!alreadyUp) {
    log("standalone not running — spawning it")
    spawnStandaloneServer()
    const ready = await waitForServer(6_000)
    if (!ready) {
      log("standalone server did not start in time")
      nmWrite({ type: "pong", ok: false, error: "server failed to start" })
      process.exit(1)
    }
    log("standalone server is up")
  } else {
    log("standalone server already running")
  }

  // Tell the extension the server is ready
  nmWrite({ type: "pong", ok: true })

  // Keep the native messaging process alive while Chrome holds the port open.
  // Read + respond to pings so Chrome doesn't time out the native host.
  let stdinBuf = Buffer.alloc(0)
  process.stdin.on("data", (chunk: Buffer) => {
    stdinBuf = Buffer.concat([stdinBuf, chunk])
    while (stdinBuf.length >= 4) {
      const msgLen = stdinBuf.readUInt32LE(0)
      if (msgLen === 0 || msgLen > 1024 * 1024) { stdinBuf = Buffer.alloc(0); break }
      if (stdinBuf.length < 4 + msgLen) break
      try {
        const msg = JSON.parse(stdinBuf.subarray(4, 4 + msgLen).toString("utf-8"))
        if (msg?.type === "ping") nmWrite({ type: "pong", ok: true })
      } catch { /**/ }
      stdinBuf = stdinBuf.subarray(4 + msgLen)
    }
  })
  process.stdin.on("end", () => {
    log("native messaging stdin closed — launcher exiting (standalone server stays alive)")
    process.exit(0)
  })
  process.stdin.resume()

  // Keep this launcher alive until stdin closes
  while (true) await Bun.sleep(30_000)
}

// ── Recording buffer ──────────────────────────────────────────────────────────
type RecordedEvent = Record<string, unknown>
const recordingBuffer: RecordedEvent[] = []
const RECORDING_BUFFER_CAP = 1000
let recordingActive = false

// ── Pending requests ──────────────────────────────────────────────────────────
const pendingRequests = new Map<string, {
  resolve: (result: unknown) => void
  reject:  (err: Error)    => void
  timer:   ReturnType<typeof setTimeout>
}>()

// ── Extension WebSocket registry ──────────────────────────────────────────────
type WsClient = { send: (data: string) => void; readyState: number }
const extensionWsMap  = new Map<string, WsClient>()
const wsOutboundQueue: string[] = []

function resolveExtensionWs(): WsClient | null {
  for (const ws of extensionWsMap.values()) {
    if (ws.readyState === 1) return ws
  }
  return null
}

function sendToExtension(msg: unknown): boolean {
  const ws = resolveExtensionWs()
  if (!ws) {
    if (wsOutboundQueue.length >= WS_QUEUE_CAP) wsOutboundQueue.shift()
    wsOutboundQueue.push(JSON.stringify(msg))
    log(`queued (no extension): ${JSON.stringify(msg).slice(0, 120)}`)
    return false
  }
  try { ws.send(JSON.stringify(msg)); return true }
  catch (err) { log(`ws send error: ${(err as Error).message}`); return false }
}

function drainOutboundQueue(): void {
  const ws = resolveExtensionWs()
  if (!ws) return
  while (wsOutboundQueue.length > 0) {
    const msg = wsOutboundQueue.shift()!
    try { ws.send(msg) } catch { wsOutboundQueue.unshift(msg); break }
  }
}

// ── Core bridge: send action → extension, await response ─────────────────────
type ExtResult = { success: boolean; data?: unknown; error?: string; tabId?: number }

function callExtension(
  action: Record<string, unknown>,
  tabId?: number
): Promise<ExtResult> {
  return new Promise((resolve, reject) => {
    const id    = crypto.randomUUID()
    const timer = setTimeout(() => {
      pendingRequests.delete(id)
      reject(new Error(
        `Extension timeout for "${action.type}" after ${REQUEST_TIMEOUT_MS / 1000}s — ` +
        `is the extension connected? (GET /health)`
      ))
    }, REQUEST_TIMEOUT_MS)
    pendingRequests.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
    sendToExtension({ id, action, tabId })
  })
}

// ── Standalone-only: Elysia HTTP + WS servers ────────────────────────────────
// Everything below only runs when launched with --standalone (or via `bun run server`).
// In native-messaging mode the file exits via runNativeMessagingMode() above.
if (STANDALONE) {

// ── Shared response schemas (for Swagger) ─────────────────────────────────────
const SuccessResponse = t.Object({
  success: t.Boolean(),
  data:    t.Optional(t.Unknown()),
  error:   t.Optional(t.String()),
  tabId:   t.Optional(t.Number()),
})

// ── Elysia app ────────────────────────────────────────────────────────────────
const app = new Elysia()

  .use(swagger({
    path: "/swagger",
    documentation: {
      info: {
        title:       "EDITH Browser Bridge",
        version:     "1.0.0",
        description: "HTTP API for controlling Chrome/Brave via the Interceptor extension. " +
          "The extension must be installed and the bridge server running for calls to succeed. " +
          "All browser actions use element refs (`e1`, `e5`, …) returned by `GET /browser/tree`.",
      },
      tags: [
        { name: "system",     description: "Server health and diagnostics" },
        { name: "navigation", description: "Page navigation" },
        { name: "actions",    description: "Click, type, hover, scroll, drag" },
        { name: "read",       description: "Read the DOM — tree, state, HTML, selectors" },
        { name: "eval",       description: "JavaScript evaluation in the page context" },
        { name: "network",    description: "Captured network traffic" },
        { name: "tabs",       description: "Tab management" },
        { name: "screenshot", description: "Page screenshots" },
        { name: "generic",    description: "Generic passthrough for any extension action" },
        { name: "recording",  description: "Record user interactions in the browser" },
      ],
    },
  }))

  // ── GET /health ──────────────────────────────────────────────────────────────
  .get("/health", () => ({
    status:             "ok",
    extensionConnected: extensionWsMap.size > 0,
    extensions:         [...extensionWsMap.keys()],
    pendingRequests:    pendingRequests.size,
    wsPort:             WS_PORT,
    httpPort:           HTTP_PORT,
  }), {
    detail: {
      tags:        ["system"],
      summary:     "Server health",
      description: "Returns extension connection status. `extensionConnected: false` means no extension has connected yet.",
    },
  })

  // ── POST /browser/navigate ────────────────────────────────────────────────
  .post("/browser/navigate", async ({ body }) => {
    return callExtension({ type: "navigate", url: body.url }, body.tabId)
  }, {
    body: t.Object({
      url:   t.String({ description: "Full URL to navigate to" }),
      tabId: t.Optional(t.Number({ description: "Target tab ID. Omit to use the active tab." })),
    }),
    response: SuccessResponse,
    detail: {
      tags:    ["navigation"],
      summary: "Navigate to URL",
    },
  })

  // ── POST /browser/click ───────────────────────────────────────────────────
  .post("/browser/click", async ({ body }) => {
    return callExtension({ type: "click", ref: body.ref, trusted: body.trusted ?? false }, body.tabId)
  }, {
    body: t.Object({
      ref:     t.String({ description: "Element ref from /browser/tree (e.g. `e5`)" }),
      tabId:   t.Optional(t.Number()),
      trusted: t.Optional(t.Boolean({ description: "Use trusted synthetic click (default false)" })),
    }),
    response: SuccessResponse,
    detail: {
      tags:    ["actions"],
      summary: "Click an element",
    },
  })

  // ── POST /browser/dblclick ────────────────────────────────────────────────
  .post("/browser/dblclick", async ({ body }) => {
    return callExtension({ type: "dblclick", ref: body.ref }, body.tabId)
  }, {
    body: t.Object({
      ref:   t.String(),
      tabId: t.Optional(t.Number()),
    }),
    response: SuccessResponse,
    detail: {
      tags:    ["actions"],
      summary: "Double-click an element",
    },
  })

  // ── POST /browser/type ────────────────────────────────────────────────────
  .post("/browser/type", async ({ body }) => {
    return callExtension(
      { type: "input_text", ref: body.ref, text: body.text, clear: body.clear ?? true },
      body.tabId
    )
  }, {
    body: t.Object({
      ref:   t.String({ description: "Element ref (input, textarea, contenteditable)" }),
      text:  t.String({ description: "Text to type" }),
      clear: t.Optional(t.Boolean({ description: "Clear existing value before typing (default true)" })),
      tabId: t.Optional(t.Number()),
    }),
    response: SuccessResponse,
    detail: {
      tags:    ["actions"],
      summary: "Type text into an element",
    },
  })

  // ── POST /browser/hover ───────────────────────────────────────────────────
  .post("/browser/hover", async ({ body }) => {
    return callExtension({ type: "hover", ref: body.ref }, body.tabId)
  }, {
    body: t.Object({
      ref:   t.String(),
      tabId: t.Optional(t.Number()),
    }),
    response: SuccessResponse,
    detail: {
      tags:    ["actions"],
      summary: "Hover over an element",
    },
  })

  // ── POST /browser/scroll ──────────────────────────────────────────────────
  .post("/browser/scroll", async ({ body }) => {
    return callExtension(
      { type: "scroll", ref: body.ref, direction: body.direction ?? "down", amount: body.amount ?? 300 },
      body.tabId
    )
  }, {
    body: t.Object({
      direction: t.Optional(t.Union([
        t.Literal("up"), t.Literal("down"), t.Literal("left"), t.Literal("right"),
      ], { description: "Scroll direction (default: down)" })),
      amount: t.Optional(t.Number({ description: "Pixels to scroll (default: 300)" })),
      ref:    t.Optional(t.String({ description: "Scroll inside a specific element (omit for page scroll)" })),
      tabId:  t.Optional(t.Number()),
    }),
    response: SuccessResponse,
    detail: {
      tags:    ["actions"],
      summary: "Scroll the page or an element",
    },
  })

  // ── GET /browser/tree ─────────────────────────────────────────────────────
  .get("/browser/tree", async ({ query }) => {
    return callExtension(
      {
        type:       "get_a11y_tree",
        filter:     query.filter ?? "all",
        depth:      query.depth ? parseInt(query.depth) : 15,
        treeFormat: "compact",
      },
      query.tabId ? parseInt(query.tabId) : undefined
    )
  }, {
    query: t.Object({
      tabId:  t.Optional(t.String({ description: "Tab ID (number as string)" })),
      filter: t.Optional(t.Union([t.Literal("all"), t.Literal("interactive")], {
        description: "all = full tree, interactive = only clickable/typable elements (default: all)",
      })),
      depth:  t.Optional(t.String({ description: "Max tree depth (default: 15)" })),
    }),
    response: SuccessResponse,
    detail: {
      tags:        ["read"],
      summary:     "Get accessibility tree",
      description: "Returns the full element tree with short-lived refs (`e1`, `e5`, …). Always re-read after DOM mutations.",
    },
  })

  // ── GET /browser/state ────────────────────────────────────────────────────
  .get("/browser/state", async ({ query }) => {
    return callExtension(
      { type: "get_state" },
      query.tabId ? parseInt(query.tabId) : undefined
    )
  }, {
    query: t.Object({
      tabId: t.Optional(t.String()),
    }),
    response: SuccessResponse,
    detail: {
      tags:        ["read"],
      summary:     "Get full page state",
      description: "Returns URL + title + element tree in one call.",
    },
  })

  // ── GET /browser/html/:ref ────────────────────────────────────────────────
  .get("/browser/html/:ref", async ({ params, query }) => {
    return callExtension(
      { type: "extract_html", ref: params.ref },
      query.tabId ? parseInt(query.tabId) : undefined
    )
  }, {
    params: t.Object({ ref: t.String({ description: "Element ref, e.g. `e5`" }) }),
    query:  t.Object({ tabId: t.Optional(t.String()) }),
    response: SuccessResponse,
    detail: {
      tags:    ["read"],
      summary: "Get raw HTML of an element",
    },
  })

  // ── GET /browser/selector/:ref ────────────────────────────────────────────
  .get("/browser/selector/:ref", async ({ params, query }) => {
    return callExtension(
      { type: "selector_get", ref: params.ref },
      query.tabId ? parseInt(query.tabId) : undefined
    )
  }, {
    params: t.Object({ ref: t.String({ description: "Element ref, e.g. `e5`" }) }),
    query:  t.Object({ tabId: t.Optional(t.String()) }),
    response: t.Object({
      success: t.Boolean(),
      data: t.Optional(t.Object({
        ref:            t.String(),
        css:            t.String({ description: "Unique CSS selector" }),
        xpath:          t.String({ description: "XPath expression" }),
        id:             t.Nullable(t.String()),
        role:           t.String(),
        ariaLabel:      t.Nullable(t.String()),
        ariaDescribedBy: t.Nullable(t.String()),
        name:           t.Nullable(t.String()),
        dataTestId:     t.Nullable(t.String()),
        placeholder:    t.Nullable(t.String()),
        tag:            t.String(),
        type:           t.Nullable(t.String()),
        text:           t.Nullable(t.String({ description: "First 120 chars of visible text" })),
      })),
      error: t.Optional(t.String()),
    }),
    detail: {
      tags:        ["read"],
      summary:     "Extract CSS / XPath selectors from a ref",
      description: "Call this before the DOM changes to persist a stable selector for later use by EDITH.",
    },
  })

  // ── POST /browser/eval ────────────────────────────────────────────────────
  .post("/browser/eval", async ({ body }) => {
    return callExtension(
      { type: "evaluate", code: body.js, world: body.main ? "MAIN" : "ISOLATED" },
      body.tabId
    )
  }, {
    body: t.Object({
      js:    t.String({ description: "JavaScript expression or statement to execute" }),
      main:  t.Optional(t.Boolean({ description: "Run in page MAIN world (access window.React etc.). Default: false (isolated world)" })),
      tabId: t.Optional(t.Number()),
    }),
    response: SuccessResponse,
    detail: {
      tags:    ["eval"],
      summary: "Execute JavaScript in the page",
    },
  })

  // ── GET /browser/net/log ──────────────────────────────────────────────────
  .get("/browser/net/log", async ({ query }) => {
    return callExtension(
      { type: "net_log", limit: query.limit ? parseInt(query.limit) : 50 },
      query.tabId ? parseInt(query.tabId) : undefined
    )
  }, {
    query: t.Object({
      tabId: t.Optional(t.String()),
      limit: t.Optional(t.String({ description: "Max entries to return (default: 50)" })),
    }),
    response: SuccessResponse,
    detail: {
      tags:        ["network"],
      summary:     "Get captured network log",
      description: "Returns captured fetch/XHR/SSE traffic. Requires passive capture to be active on the tab.",
    },
  })

  // ── GET /browser/tabs ─────────────────────────────────────────────────────
  .get("/browser/tabs", async () => {
    return callExtension({ type: "tab_list" })
  }, {
    response: SuccessResponse,
    detail: {
      tags:    ["tabs"],
      summary: "List all open tabs",
    },
  })

  // ── POST /browser/tab ─────────────────────────────────────────────────────
  .post("/browser/tab", async ({ body }) => {
    return callExtension({ type: "tab_create", url: body.url, active: body.active ?? false })
  }, {
    body: t.Object({
      url:    t.Optional(t.String({ description: "URL to open (omit for blank tab)" })),
      active: t.Optional(t.Boolean({ description: "Switch to the new tab (default: false — background)" })),
    }),
    response: SuccessResponse,
    detail: {
      tags:    ["tabs"],
      summary: "Open a new tab",
    },
  })

  // ── DELETE /browser/tab/:id ───────────────────────────────────────────────
  .delete("/browser/tab/:id", async ({ params }) => {
    return callExtension({ type: "tab_close", tabId: parseInt(params.id) })
  }, {
    params: t.Object({ id: t.String({ description: "Tab ID to close" }) }),
    response: SuccessResponse,
    detail: {
      tags:    ["tabs"],
      summary: "Close a tab",
    },
  })

  // ── POST /browser/tab/switch ──────────────────────────────────────────────
  .post("/browser/tab/switch", async ({ body }) => {
    return callExtension({ type: "tab_switch", tabId: body.tabId })
  }, {
    body: t.Object({
      tabId: t.Number({ description: "Tab ID to focus" }),
    }),
    response: SuccessResponse,
    detail: {
      tags:    ["tabs"],
      summary: "Switch to a tab",
    },
  })

  // ── POST /browser/screenshot ──────────────────────────────────────────────
  .post("/browser/screenshot", async ({ body }) => {
    return callExtension(
      { type: body?.pixel ? "page_capture" : "screenshot" },
      body?.tabId
    )
  }, {
    body: t.Optional(t.Object({
      tabId: t.Optional(t.Number()),
      pixel: t.Optional(t.Boolean({ description: "Use pixel-true capture (requires window focus). Default: DOM render (no focus needed)." })),
    })),
    response: SuccessResponse,
    detail: {
      tags:    ["screenshot"],
      summary: "Take a screenshot",
    },
  })

  // ── POST /browser/wait ────────────────────────────────────────────────────
  .post("/browser/wait", async ({ body }) => {
    const action = body.selector
      ? { type: "wait_for", selector: body.selector, timeout: body.timeout ?? 5000 }
      : { type: "wait",     ms: body.timeout ?? 500 }
    return callExtension(action, body.tabId)
  }, {
    body: t.Object({
      selector: t.Optional(t.String({ description: "CSS selector to wait for. Omit to wait a fixed duration." })),
      timeout:  t.Optional(t.Number({ description: "Max wait in ms. With selector: timeout for element to appear. Without: sleep duration. Default: 5000 / 500." })),
      tabId:    t.Optional(t.Number()),
    }),
    response: SuccessResponse,
    detail: {
      tags:    ["actions"],
      summary: "Wait for a selector or a fixed duration",
    },
  })

  // ── POST /browser/find ────────────────────────────────────────────────────
  .post("/browser/find", async ({ body }) => {
    return callExtension({ type: "find_element", description: body.description }, body.tabId)
  }, {
    body: t.Object({
      description: t.String({ description: "Natural-language description of the element (e.g. 'the blue submit button')" }),
      tabId:       t.Optional(t.Number()),
    }),
    response: SuccessResponse,
    detail: {
      tags:        ["read"],
      summary:     "Find element by natural-language description",
      description: "Returns the ref of the best semantic match. Useful when you don't have a ref yet.",
    },
  })

  // ── POST /browser/recording/start ────────────────────────────────────────
  .post("/browser/recording/start", async ({ body }) => {
    recordingBuffer.length = 0   // clear previous session
    recordingActive = true
    const result = await callExtension({ type: "start_recording" }, body?.tabId)
    return result
  }, {
    body: t.Optional(t.Object({
      tabId: t.Optional(t.Number({ description: "Tab to record. Omit for active tab." })),
    })),
    response: SuccessResponse,
    detail: {
      tags:        ["recording"],
      summary:     "Start recording user interactions",
      description: "Attaches event listeners in the page. Clears any previous recording buffer.",
    },
  })

  // ── POST /browser/recording/stop ─────────────────────────────────────────
  .post("/browser/recording/stop", async ({ body }) => {
    recordingActive = false
    const result = await callExtension({ type: "stop_recording" }, body?.tabId)
    return result
  }, {
    body: t.Optional(t.Object({
      tabId: t.Optional(t.Number()),
    })),
    response: SuccessResponse,
    detail: {
      tags:    ["recording"],
      summary: "Stop recording user interactions",
    },
  })

  // ── GET /browser/recording/events ────────────────────────────────────────
  .get("/browser/recording/events", ({ query }) => {
    const events = [...recordingBuffer]
    if (query.clear !== "false") recordingBuffer.length = 0
    return {
      success: true,
      data: {
        count:  events.length,
        active: recordingActive,
        events,
      },
    }
  }, {
    query: t.Object({
      clear: t.Optional(t.String({ description: "Set to 'false' to keep events in buffer after reading (default: clears buffer)" })),
    }),
    response: t.Object({
      success: t.Boolean(),
      data: t.Object({
        count:  t.Number(),
        active: t.Boolean(),
        events: t.Array(t.Unknown()),
      }),
    }),
    detail: {
      tags:        ["recording"],
      summary:     "Get recorded events",
      description: "Returns all buffered events (up to 1000). Clears the buffer by default — pass `?clear=false` to keep them.",
    },
  })

  // ── POST /browser/action ──────────────────────────────────────────────────
  .post("/browser/action", async ({ body }) => {
    return callExtension(body.action, body.tabId)
  }, {
    body: t.Object({
      action: t.Object({
        type: t.String({ description: "Any extension action type (see router.ts for the full list)" }),
      }, {
        additionalProperties: true,
        description: "Full action object forwarded verbatim to the extension router.",
      }),
      tabId: t.Optional(t.Number()),
    }),
    response: SuccessResponse,
    detail: {
      tags:        ["generic"],
      summary:     "Generic action passthrough",
      description: "Forwards any action directly to the extension router. Use this for actions not covered by the named endpoints (monitor_start, scene_*, canvas_*, cookies_*, history_*, drag, select_option, etc.).",
    },
  })

  .listen(HTTP_PORT)

// ── WebSocket server — extension connects here ────────────────────────────────
// Kept as a separate Bun.serve instance so the extension WS URL (port 19222)
// stays unchanged and no extension code needs to be modified.
Bun.serve<undefined>({
  port: WS_PORT,
  fetch(req, server) {
    if (server.upgrade(req, {})) return undefined
    return new Response(
      JSON.stringify({ status: "edith-bridge-ws", wsPort: WS_PORT, httpPort: HTTP_PORT }),
      { headers: { "Content-Type": "application/json" } }
    )
  },
  websocket: {
    open(ws) {
      log("extension connected")
    },
    message(ws, raw) {
      const str = typeof raw === "string" ? raw : Buffer.from(raw as ArrayBuffer).toString("utf-8")
      let msg: Record<string, unknown>
      try { msg = JSON.parse(str) } catch { return }

      // Registration handshake
      if (msg.type === "extension") {
        const ctxId = typeof msg.contextId === "string" ? msg.contextId : "default"
        const oldCtx = (ws as unknown as Record<string, unknown>).__contextId as string | undefined
        if (oldCtx && oldCtx !== ctxId && extensionWsMap.get(oldCtx) === (ws as unknown as WsClient)) {
          extensionWsMap.delete(oldCtx)
        }
        ;(ws as unknown as Record<string, unknown>).__contextId = ctxId
        extensionWsMap.set(ctxId, ws as unknown as WsClient)
        log(`extension registered [ctx: ${ctxId}]`)
        drainOutboundQueue()
        return
      }

      if (msg.type === "keepalive") return

      // Monitor / network events
      if (msg.type === "event") {
        if (msg.event === "recorded_action" && recordingActive) {
          if (recordingBuffer.length < RECORDING_BUFFER_CAP) {
            recordingBuffer.push(msg.data as RecordedEvent)
          }
        }
        log(`event: ${msg.event} ${str.slice(0, 200)}`)
        return
      }

      // Response to a pending HTTP request
      if (typeof msg.id === "string" && msg.result !== undefined) {
        const pending = pendingRequests.get(msg.id)
        if (pending) {
          clearTimeout(pending.timer)
          pendingRequests.delete(msg.id)
          pending.resolve(msg.result)
        }
        return
      }
    },
    close(ws) {
      const ctxId = (ws as unknown as Record<string, unknown>).__contextId as string | undefined
      if (ctxId && extensionWsMap.get(ctxId) === (ws as unknown as WsClient)) {
        extensionWsMap.delete(ctxId)
      }
      log(`extension disconnected [ctx: ${ctxId ?? "unknown"}]`)
    },
  },
})

log(`EDITH browser bridge ready`)
log(`  Swagger UI         : http://localhost:${HTTP_PORT}/swagger`)
log(`  OpenAPI spec       : http://localhost:${HTTP_PORT}/swagger/json`)
log(`  Extension WS       : ws://localhost:${WS_PORT}`)
log(`  Log                : ${LOG_PATH}`)

// Keep standalone process alive
async function keepAlive() { while (true) await Bun.sleep(30_000) }
keepAlive()

} // end if (STANDALONE)

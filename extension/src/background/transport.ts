import { handleDaemonMessage, drainMessageQueue, pendingRequests } from "./message-dispatch"
import { safeNativePortDisconnect, safeNativePortPing, safeNativePortPost, shouldSkipNativeKeepalive } from "./native-port-lifecycle"
import { recoverPendingRequestsAfterNativeDisconnect } from "./pending-request-recovery"
import { INITIAL_RECONNECT_DELAY_MS, delayWithJitter, nextReconnectDelay } from "./reconnect-lifecycle"

type ActiveTransport = "none" | "native" | "websocket"
export type HostDeliveryResult = "sent" | "queued" | "failed"

export let nativePort: chrome.runtime.Port | null = null
export let activeTransport: ActiveTransport = "none"
let isConnecting = false
let nativeReconnectDelay = INITIAL_RECONNECT_DELAY_MS
let wsReconnectDelay = INITIAL_RECONNECT_DELAY_MS
let nativeReconnectTimer: ReturnType<typeof setTimeout> | null = null
let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null

let wsChannel: WebSocket | null = null
let wsReady = false
let wsKeepAliveTimer: ReturnType<typeof setInterval> | null = null
let keepalivePongTimer: ReturnType<typeof setTimeout> | null = null
let pendingHandshakePort: chrome.runtime.Port | null = null
let lastNativeActivityAt = 0
const WS_URL = "ws://localhost:19222"
export const NATIVE_KEEPALIVE_PONG_TIMEOUT_MS = 15_000
export const RECENT_NATIVE_ACTIVITY_GRACE_MS = 10_000
const OUTBOUND_RECOVERY_QUEUE_CAP = 50
const outboundRecoveryQueue: unknown[] = []

function describeOutboundMessage(msg: unknown): string {
  const candidate = msg as { id?: unknown; result?: { error?: unknown } } | null
  if (candidate && typeof candidate.id === "string") {
    const error = typeof candidate.result?.error === "string" ? ` (${candidate.result.error})` : ""
    return `${candidate.id}${error}`
  }
  return JSON.stringify(msg).slice(0, 200)
}

function emitEvent(event: string, data: Record<string, unknown> = {}) {
  sendToHost({ type: "event", event, ...data })
}

function clearNativeStateFor(port: chrome.runtime.Port | null): void {
  if (nativePort === port) nativePort = null
  if (pendingHandshakePort === port) pendingHandshakePort = null
  if (activeTransport === "native") activeTransport = "none"
}

function disconnectNativePort(port: chrome.runtime.Port | null): void {
  if (!port) return
  safeNativePortDisconnect(port)
  if (keepalivePongTimer) {
    clearTimeout(keepalivePongTimer)
    keepalivePongTimer = null
  }
  clearNativeStateFor(port)
}

function postNative(msg: unknown, port = nativePort): boolean {
  if (!port) return false
  const res = safeNativePortPost(port, msg)
  if (res.posted) return true
  console.error("nativePort.postMessage threw (port disconnected before onDisconnect fired):", res.error)
  clearNativeStateFor(port)
  scheduleNativeReconnect()
  return false
}

function isWsOpen(): boolean {
  if (!wsReady || !wsChannel || wsChannel.readyState !== WebSocket.OPEN) return false
  return true
}

function sendWs(msg: unknown): boolean {
  const channel = wsChannel
  if (!wsReady || !channel || channel.readyState !== WebSocket.OPEN) return false
  try {
    channel.send(JSON.stringify(msg))
    return true
  } catch {
    return false
  }
}

function enqueueOutboundRecovery(msg: unknown): HostDeliveryResult {
  if (outboundRecoveryQueue.length >= OUTBOUND_RECOVERY_QUEUE_CAP) {
    const dropped = outboundRecoveryQueue.shift()
    console.error("final delivery failure for queued outbound message:", describeOutboundMessage(dropped))
  }
  outboundRecoveryQueue.push(msg)
  return "queued"
}

function drainOutboundRecoveryQueue(): void {
  while (outboundRecoveryQueue.length > 0) {
    const msg = outboundRecoveryQueue[0]
    if (!sendWs(msg)) return
    outboundRecoveryQueue.shift()
  }
}

export function sendToHost(msg: unknown, forceWs?: boolean, allowQueue = false): HostDeliveryResult {
  if (forceWs) {
    if (sendWs(msg)) return "sent"
    return allowQueue ? enqueueOutboundRecovery(msg) : "failed"
  }
  if (activeTransport === "native" && nativePort) {
    if (postNative(msg)) return "sent"
    // fall through to ws channel if native postMessage failed
  }
  if (activeTransport === "websocket" && wsReady && wsChannel) {
    if (sendWs(msg)) return "sent"
    return allowQueue ? enqueueOutboundRecovery(msg) : "failed"
  }
  if (nativePort) {
    if (postNative(msg)) return "sent"
    // fall through to ws channel if native postMessage failed
  }
  if (wsReady && wsChannel) {
    if (sendWs(msg)) return "sent"
  }
  return allowQueue ? enqueueOutboundRecovery(msg) : "failed"
}

function scheduleWsReconnect(): void {
  if (wsReconnectTimer) return
  if (wsChannel && (wsChannel.readyState === WebSocket.OPEN || wsChannel.readyState === WebSocket.CONNECTING)) return
  const delay = delayWithJitter(wsReconnectDelay)
  wsReconnectTimer = setTimeout(() => {
    wsReconnectTimer = null
    connectWsChannel()
  }, delay)
  wsReconnectDelay = nextReconnectDelay(wsReconnectDelay)
}

// (original native transport connectToHost removed — see EDITH spawn version below)

function startWsKeepAlive(): void {
  if (wsKeepAliveTimer) clearInterval(wsKeepAliveTimer)
  wsKeepAliveTimer = setInterval(() => {
    if (!wsChannel || wsChannel.readyState !== WebSocket.OPEN) {
      if (wsKeepAliveTimer) clearInterval(wsKeepAliveTimer)
      wsKeepAliveTimer = null
      return
    }
    try { wsChannel.send(JSON.stringify({ type: "keepalive", timestamp: Date.now() })) } catch {}
  }, 20_000)
}

function stopWsKeepAlive(): void {
  if (wsKeepAliveTimer) clearInterval(wsKeepAliveTimer)
  wsKeepAliveTimer = null
}

async function getOrCreateContextId(): Promise<string> {
  const stored = await chrome.storage.local.get("contextId") as { contextId?: string }
  if (stored.contextId) return stored.contextId
  const id = crypto.randomUUID()
  await chrome.storage.local.set({ contextId: id })
  return id
}

export function connectWsChannel(): void {
  if (wsChannel && (wsChannel.readyState === WebSocket.OPEN || wsChannel.readyState === WebSocket.CONNECTING)) return
  try {
    const ws = new WebSocket(WS_URL)
    ws.onopen = async () => {
      wsChannel = ws
      wsReady = true
      if (wsReconnectTimer) {
        clearTimeout(wsReconnectTimer)
        wsReconnectTimer = null
      }
      startWsKeepAlive()
      const contextId = await getOrCreateContextId()
      if (ws.readyState !== WebSocket.OPEN) return
      try {
        ws.send(JSON.stringify({ type: "extension", contextId }))
      } catch (err) {
        console.error("ws handshake send error:", err)
        ws.close()
        return
      }
      console.log("ws channel connected")
      if (activeTransport !== "native") {
        activeTransport = "websocket"
        wsReconnectDelay = INITIAL_RECONNECT_DELAY_MS
        isConnecting = false
        console.log("connection ready via ws channel")
        drainMessageQueue()
      }
      drainOutboundRecoveryQueue()
    }
    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(typeof event.data === "string" ? event.data : "")
        console.log("ws onmessage:", JSON.stringify(msg).slice(0, 200))
        if (msg.id && msg.action) {
          msg._viaWs = true
          handleDaemonMessage(msg)
        }
      } catch (err) {
        console.error("ws onmessage error:", err)
      }
    }
    ws.onclose = () => {
      stopWsKeepAlive()
      wsReady = false
      wsChannel = null
      if (activeTransport === "websocket") activeTransport = "none"
      scheduleWsReconnect()
    }
    ws.onerror = () => {
      stopWsKeepAlive()
      wsReady = false
      wsChannel = null
      if (activeTransport === "websocket") activeTransport = "none"
      scheduleWsReconnect()
    }
  } catch {
    wsReady = false
    wsChannel = null
    if (activeTransport === "websocket") activeTransport = "none"
    scheduleWsReconnect()
  }
}

// --- SW Keepalive responder (content script heartbeat) ---
let lastSwKeepalive = 0

export function registerSwKeepaliveListener(): void {
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type !== "sw_keepalive") return false
    const now = Date.now()
    if (now - lastSwKeepalive < 20_000) {
      sendResponse({ leader: false })
    } else {
      lastSwKeepalive = now
      sendResponse({ leader: true })
    }
    return false
  })
}

export function registerRecordingEventListener(): void {
  chrome.runtime.onMessage.addListener((msg, _sender, _sendResponse) => {
    if (msg.type !== "recorded_event") return false
    sendToHost({ type: "event", event: "recorded_action", data: msg.event }, true)
    return false
  })
}

export function registerStorageContextListener(): void {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes.contextId) return
    const newId = changes.contextId.newValue
    if (typeof newId !== "string" || newId.length === 0) return
    if (!newId || !wsChannel || wsChannel.readyState !== WebSocket.OPEN) return
    try {
      wsChannel.send(JSON.stringify({ type: "extension", contextId: newId }))
    } catch (err) {
      console.error("ws context re-register error:", err)
    }
  })
}

// EDITH fork: connectToHost() is used ONLY to auto-spawn the bridge server via
// native messaging. It is NOT used as a message transport — WebSocket handles that.
// Chrome spawns the server binary, which starts HTTP :3000 + WS :19222, then
// the extension connects over WebSocket as normal.
let spawnInFlight = false

export function connectToHost(): void {
  if (spawnInFlight) return
  spawnInFlight = true

  let port: chrome.runtime.Port
  try {
    port = chrome.runtime.connectNative("com.edith.bridge")
  } catch (err) {
    console.warn("connectNative failed (bridge not installed?):", err)
    spawnInFlight = false
    return
  }

  const timeout = setTimeout(() => {
    console.warn("bridge spawn timeout — is install-edith.sh/ps1 run?")
    try { port.disconnect() } catch { /**/ }
    spawnInFlight = false
  }, 10_000)

  port.onMessage.addListener((msg: { type?: string; ok?: boolean }) => {
    if (msg.type === "pong") {
      clearTimeout(timeout)
      spawnInFlight = false
      console.log("bridge server confirmed running — WS channel will connect")
      // Close the native port — we don't need it as a transport.
      // The standalone server process is detached and survives this disconnect.
      try { port.disconnect() } catch { /**/ }
    }
  })

  port.onDisconnect.addListener(() => {
    clearTimeout(timeout)
    spawnInFlight = false
    const err = chrome.runtime.lastError
    if (err) console.warn("bridge native port disconnected:", err.message)
  })

  try { port.postMessage({ type: "ping" }) } catch { /**/ }
}

export function registerAlarmListener(): void {
  chrome.alarms.create("keepalive", { periodInMinutes: 0.5 })
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== "keepalive") return
    // Reconnect WebSocket if dropped
    if (!wsChannel || wsChannel.readyState === WebSocket.CLOSED) {
      connectWsChannel()
      // If WS keeps failing, try to respawn the server
      if (!wsReady) connectToHost()
    }
  })
}

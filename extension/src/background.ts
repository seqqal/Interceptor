// EDITH fork:
//   • connectToHost()  → spawns the bridge server via native messaging (auto-start)
//   • connectWsChannel() → actual transport (WebSocket to the running server)
//   • ensureInterceptorGroup removed → any tab is controllable (no group enforcement)
import { connectToHost, connectWsChannel, registerAlarmListener, registerSwKeepaliveListener, registerStorageContextListener, registerRecordingEventListener } from "./background/transport"
import { registerCdpListeners } from "./background/cdp"
import { registerTabGroupListeners } from "./background/tab-group"

// Register all event listeners
registerCdpListeners()
registerTabGroupListeners()
registerAlarmListener()
registerSwKeepaliveListener()
registerStorageContextListener()
registerRecordingEventListener()

// On install / browser start: spawn server first, then open WS channel.
// connectToHost() fires native messaging → Chrome auto-starts the binary →
// binary confirms pong → connectWsChannel() connects to ws://localhost:19222.
chrome.runtime.onInstalled.addListener(() => { connectToHost(); connectWsChannel() })
chrome.runtime.onStartup.addListener(()   => { connectToHost(); connectWsChannel() })

connectToHost()
connectWsChannel()

// EDITH fork: native messaging removed — WebSocket is the only transport.
// ensureInterceptorGroup removed so any tab can be controlled (no group enforcement).
import { connectWsChannel, registerAlarmListener, registerSwKeepaliveListener, registerStorageContextListener } from "./background/transport"
import { registerCdpListeners } from "./background/cdp"
import { registerTabGroupListeners } from "./background/tab-group"

// Register all event listeners
registerCdpListeners()
registerTabGroupListeners()
registerAlarmListener()
registerSwKeepaliveListener()
registerStorageContextListener()

// Startup connections — WebSocket only
chrome.runtime.onInstalled.addListener(() => { connectWsChannel() })
chrome.runtime.onStartup.addListener(()   => { connectWsChannel() })

connectWsChannel()

# EDITH Browser Bridge — `server/`

HTTP API bridge between the EDITH Symfony orchestrator and the Chrome extension.

## Architecture

```
EDITH Symfony  ──HTTP──▶  server/index.ts  ──WS──▶  Chrome Extension SW  ──▶  DOM
                            :3000 (HTTP)      :19222
```

## Start

```bash
# First-time setup (install elysia + @elysiajs/swagger)
bun install

bun run server          # production
bun run server:dev      # watch mode (auto-restarts on file change)
```

## Swagger UI

Once running, open **http://localhost:3000/swagger** in your browser.

The raw OpenAPI 3.0 spec is at **http://localhost:3000/swagger/json**.

Environment variables (all optional):

| Variable | Default | Description |
|---|---|---|
| `EDITH_HTTP_PORT` | `3000` | HTTP REST API port (Symfony calls this) |
| `EDITH_WS_PORT` | `19222` | WebSocket port (Chrome extension connects here) |
| `EDITH_LOG_PATH` | `/tmp/edith-bridge.log` | Log file path |

## Install the extension

Load `extension/dist/` as an unpacked extension in Chrome/Brave:
1. Open `chrome://extensions`
2. Enable **Developer mode**
3. Click **Load unpacked** → select `extension/dist/`

Build the extension first: `bun run build` (or see `scripts/build.sh`).

## REST API

All endpoints return JSON: `{ success: boolean, data?: any, error?: string }`.

### Health

```http
GET /health
```
Returns extension connection status and pending request count.

### Navigation

```http
POST /browser/navigate
{ "url": "https://example.com", "tabId": 123 }
```

### Element tree

```http
GET /browser/tree?tabId=123&filter=all&depth=10
```
Returns the accessibility tree with element refs (`e1`, `e5`, …).

### Click

```http
POST /browser/click
{ "ref": "e5", "tabId": 123, "trusted": false }
```

### Type

```http
POST /browser/type
{ "ref": "e5", "text": "hello world", "clear": true, "tabId": 123 }
```

### Double-click

```http
POST /browser/dblclick
{ "ref": "e5" }
```

### Hover

```http
POST /browser/hover
{ "ref": "e5" }
```

### Scroll

```http
POST /browser/scroll
{ "direction": "down", "amount": 300, "ref": "e5", "tabId": 123 }
```

### CSS / XPath selector extraction ✨ (EDITH-specific)

```http
GET /browser/selector/e5?tabId=123
```

Response:
```json
{
  "success": true,
  "data": {
    "ref": "e5",
    "css": "#submit-btn",
    "xpath": "//*[@id='submit-btn']",
    "id": "submit-btn",
    "role": "button",
    "ariaLabel": "Submit form",
    "dataTestId": "submit-btn",
    "name": null,
    "tag": "button",
    "text": "Submit"
  }
}
```

### Raw HTML of element

```http
GET /browser/html/e5?tabId=123
```

### JavaScript evaluation

```http
POST /browser/eval
{ "js": "document.title", "tabId": 123, "main": false }
```
`main: true` runs in the page's MAIN world (can access `window.React`, etc.).

### Network log

```http
GET /browser/net/log?tabId=123&limit=50
```
Returns captured fetch/XHR traffic (requires passive capture to be enabled).

### Page state (full)

```http
GET /browser/state?tabId=123
```
Returns URL + title + full element tree in one call.

### Screenshot

```http
POST /browser/screenshot
{ "tabId": 123 }
```
Returns base64 PNG via DOM render (no focus required).

### Tabs

```http
GET  /browser/tabs              → list all open tabs
POST /browser/tab               { "url": "...", "active": false }  → open new tab
DEL  /browser/tab/:id           → close tab
POST /browser/tab/switch        { "tabId": 123 }
```

### Wait

```http
POST /browser/wait
{ "selector": ".loaded", "timeout": 5000, "tabId": 123 }
```
Omit `selector` for a plain millisecond delay: `{ "timeout": 500 }`.

### Find element by description

```http
POST /browser/find
{ "description": "the blue submit button", "tabId": 123 }
```
Returns the ref of the best-matching element.

### Recording user interactions ✨ (EDITH-specific)

Record what the user does in the browser and replay it as structured events.

**Start recording** — clears the buffer and attaches event listeners in the page:
```http
POST /browser/recording/start
{ "tabId": 123 }
```

**Stop recording** — detaches listeners:
```http
POST /browser/recording/stop
```

**Get recorded events** — returns the buffer and clears it by default:
```http
GET /browser/recording/events
GET /browser/recording/events?clear=false   ← keep events in buffer
```

Response:
```json
{
  "success": true,
  "data": {
    "count": 3,
    "active": false,
    "events": [
      {
        "action": "navigate",
        "timestamp": 1716300000000,
        "url": "https://app.example.com/login"
      },
      {
        "action": "input",
        "timestamp": 1716300001500,
        "url": "https://app.example.com/login",
        "tag": "input",
        "type": "email",
        "name": "email",
        "css": "input[name=\"email\"]",
        "xpath": "//input[@name=\"email\"]",
        "value": "user@example.com"
      },
      {
        "action": "click",
        "timestamp": 1716300003000,
        "url": "https://app.example.com/login",
        "tag": "button",
        "dataTestId": "login-btn",
        "css": "[data-testid=\"login-btn\"]",
        "xpath": "//*[@data-testid=\"login-btn\"]",
        "text": "Sign in"
      }
    ]
  }
}
```

Each event includes: `action`, `timestamp`, `url`, `tag`, `css`, `xpath`, and whichever of `id`, `name`, `type`, `ariaLabel`, `dataTestId`, `placeholder`, `text`, `value` are present on the element.

Captured actions: `click`, `input`, `change`, `submit`, `keydown` (Enter/Escape/Tab/…), `navigate`.

Passwords are automatically masked as `"***"`.

### Generic action passthrough

For any action not covered by the named endpoints:

```http
POST /browser/action
{
  "action": { "type": "select_option", "ref": "e5", "value": "France" },
  "tabId": 123
}
```

## Typical EDITH agent flow

```
1. POST /browser/navigate { url: "https://app.example.com/form" }
2. GET  /browser/tree                    → get refs
3. POST /browser/click   { ref: "e12" } → open dropdown
4. GET  /browser/tree                    → refresh refs after DOM change
5. POST /browser/type    { ref: "e15", text: "Paris" }
6. GET  /browser/selector/e15           → persist CSS selector for re-use
7. POST /browser/click   { ref: "e18" } → submit
8. GET  /browser/net/log                → verify API call was made
```

## Notes on refs

- Refs (`e1`, `e5`, …) are **short-lived** — they're invalidated after DOM mutations.
- Always re-read the tree after clicks/navigation before using refs again.
- Use `GET /browser/selector/:ref` to extract a **persistent CSS selector** from a ref
  before the DOM changes — store that selector in EDITH's memory instead of the ref.

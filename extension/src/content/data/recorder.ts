/**
 * recorder.ts — User interaction recorder
 *
 * Activated via start_recording / stop_recording actions from the server.
 * Captures click, input, change, submit, keydown (special keys), and navigation
 * events, then streams them to the server via chrome.runtime.sendMessage →
 * background → WebSocket.
 */

import { getElementSelectors } from "./selector"

let isRecording = false

// ── Element info snapshot ─────────────────────────────────────────────────────

function snapshotElement(el: Element): Record<string, unknown> {
  const htmlEl = el as HTMLElement
  const tag    = el.tagName.toLowerCase()
  const { css, xpath } = getElementSelectors(el)

  return {
    tag,
    css,
    xpath,
    id:          htmlEl.id                                                        || null,
    name:        el.getAttribute("name")                                          || null,
    type:        el.getAttribute("type")                                          || null,
    ariaLabel:   el.getAttribute("aria-label")                                    || null,
    dataTestId:  el.getAttribute("data-testid") || el.getAttribute("data-test-id") || null,
    placeholder: el.getAttribute("placeholder")                                   || null,
    text:        (htmlEl.innerText || htmlEl.textContent || "").trim().slice(0, 80) || null,
  }
}

// ── Emit helper ───────────────────────────────────────────────────────────────

function emit(event: Record<string, unknown>): void {
  try {
    chrome.runtime.sendMessage({ type: "recorded_event", event })
  } catch { /**/ }
}

// ── Listeners ─────────────────────────────────────────────────────────────────

function onClickCapture(e: MouseEvent): void {
  if (!isRecording) return
  const el = e.target as Element | null
  if (!el || el.nodeType !== 1) return
  emit({
    action:    "click",
    timestamp: Date.now(),
    url:       location.href,
    ...snapshotElement(el),
  })
}

function onInputCapture(e: Event): void {
  if (!isRecording) return
  const el = e.target as HTMLInputElement | null
  if (!el) return
  emit({
    action:    "input",
    timestamp: Date.now(),
    url:       location.href,
    value:     el.type === "password" ? "***" : el.value ?? null,
    ...snapshotElement(el),
  })
}

function onChangeCapture(e: Event): void {
  if (!isRecording) return
  const el = e.target as HTMLInputElement | null
  if (!el) return
  emit({
    action:    "change",
    timestamp: Date.now(),
    url:       location.href,
    value:     el.type === "password" ? "***" : (el.value ?? null),
    ...snapshotElement(el),
  })
}

function onSubmitCapture(e: SubmitEvent): void {
  if (!isRecording) return
  const el = e.target as Element | null
  if (!el) return
  emit({
    action:    "submit",
    timestamp: Date.now(),
    url:       location.href,
    ...snapshotElement(el),
  })
}

const SPECIAL_KEYS = new Set([
  "Enter", "Escape", "Tab", "Backspace", "Delete",
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
  "Home", "End", "PageUp", "PageDown",
])

function onKeydownCapture(e: KeyboardEvent): void {
  if (!isRecording) return
  if (!SPECIAL_KEYS.has(e.key)) return
  const el = e.target as Element | null
  if (!el) return
  emit({
    action:    "keydown",
    key:       e.key,
    timestamp: Date.now(),
    url:       location.href,
    ...snapshotElement(el),
  })
}

function onNavigation(): void {
  if (!isRecording) return
  emit({
    action:    "navigate",
    timestamp: Date.now(),
    url:       location.href,
  })
}

// ── Attach / detach ───────────────────────────────────────────────────────────

function attachListeners(): void {
  document.addEventListener("click",   onClickCapture,  { capture: true, passive: true })
  document.addEventListener("input",   onInputCapture,  { capture: true, passive: true })
  document.addEventListener("change",  onChangeCapture, { capture: true, passive: true })
  document.addEventListener("submit",  onSubmitCapture, { capture: true, passive: true })
  document.addEventListener("keydown", onKeydownCapture, { capture: true, passive: true })
  window.addEventListener("popstate",  onNavigation)
}

function detachListeners(): void {
  document.removeEventListener("click",   onClickCapture,  true)
  document.removeEventListener("input",   onInputCapture,  true)
  document.removeEventListener("change",  onChangeCapture, true)
  document.removeEventListener("submit",  onSubmitCapture, true)
  document.removeEventListener("keydown", onKeydownCapture, true)
  window.removeEventListener("popstate",  onNavigation)
}

// ── Exported action handlers ──────────────────────────────────────────────────

export function handleStartRecording(): { success: boolean } {
  if (!isRecording) {
    isRecording = true
    attachListeners()
  }
  return { success: true }
}

export function handleStopRecording(): { success: boolean } {
  if (isRecording) {
    isRecording = false
    detachListeners()
  }
  return { success: true }
}

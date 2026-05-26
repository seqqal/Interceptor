/**
 * selector.ts — CSS / XPath selector extraction
 *
 * Given a ref that resolves to a DOM element, returns all the selector
 * handles EDITH needs to store a persistent pointer to the element:
 *   css, xpath, id, role, ariaLabel, dataTestId, name, text snippet.
 *
 * Used by the `selector_get` action dispatched from server/index.ts via
 *   GET /browser/selector/:ref
 */

import { resolveRef } from "../ref-registry"

// ── CSS selector ─────────────────────────────────────────────────────────────

function escapeCss(str: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(str)
  }
  return str.replace(/([!"#$%&'()*+,.\/:;<=>?@[\\\]^`{|}~])/g, "\\$1")
}

/**
 * Returns a self-contained CSS anchor for `el` if it has any stable
 * identifying attribute — id, data-testid, aria-label, or name (form fields).
 * Returns null if none found (caller must keep walking up).
 */
function stableCssAnchor(el: Element): string | null {
  if (el.id) return `#${escapeCss(el.id)}`

  const testId = el.getAttribute("data-testid") || el.getAttribute("data-test-id")
  if (testId) return `[data-testid="${escapeCss(testId)}"]`

  const ariaLabel = el.getAttribute("aria-label")
  if (ariaLabel) return `[aria-label="${escapeCss(ariaLabel)}"]`

  const name = el.getAttribute("name")
  const tag  = el.tagName.toLowerCase()
  if (name && ["input","select","textarea","form","button"].includes(tag)) {
    return `${tag}[name="${escapeCss(name)}"]`
  }

  return null
}

function buildCSSSelector(el: Element): string {
  // Check the element itself first
  const self = stableCssAnchor(el)
  if (self) return self

  const parts: string[] = []
  let current: Element | null = el

  while (current && current !== document.body && current !== document.documentElement) {
    // Check every ancestor for a stable anchor — not just id
    if (current !== el) {
      const anchor = stableCssAnchor(current)
      if (anchor) {
        parts.unshift(anchor)
        break
      }
    }

    let segment = current.tagName.toLowerCase()

    // Add meaningful class names (skip utility/generated ones)
    const classes = [...current.classList].filter(c =>
      !c.startsWith("__interceptor") &&
      !/^[a-z]{1,2}[0-9]/.test(c) &&
      c.length <= 40
    )
    if (classes.length > 0) {
      segment += classes.slice(0, 3).map(c => `.${escapeCss(c)}`).join("")
    }

    // Disambiguate siblings with the same tag
    const parent = current.parentElement
    if (parent) {
      const sameTags = [...parent.children].filter(s => s.tagName === current!.tagName)
      if (sameTags.length > 1) {
        segment += `:nth-of-type(${sameTags.indexOf(current) + 1})`
      }
    }

    parts.unshift(segment)
    current = current.parentElement
  }

  return parts.join(" > ") || el.tagName.toLowerCase()
}

// ── XPath ─────────────────────────────────────────────────────────────────────

/**
 * Returns a self-contained XPath anchor for `el` if it has any stable
 * identifying attribute — same priority order as stableCssAnchor.
 */
function stableXPathAnchor(el: Element): string | null {
  if (el.id) return `//*[@id="${el.id}"]`

  const testId = el.getAttribute("data-testid") || el.getAttribute("data-test-id")
  if (testId) return `//*[@data-testid="${testId}"]`

  const ariaLabel = el.getAttribute("aria-label")
  if (ariaLabel) return `//*[@aria-label="${ariaLabel}"]`

  const name = el.getAttribute("name")
  const tag  = el.tagName.toLowerCase()
  if (name && ["input","select","textarea","form","button"].includes(tag)) {
    return `//${tag}[@name="${name}"]`
  }

  return null
}

function buildXPath(el: Element): string {
  // Check the element itself first
  const self = stableXPathAnchor(el)
  if (self) return self

  const parts: string[] = []
  let current: Element | null = el

  while (current && current !== document.documentElement) {
    // Check every ancestor for a stable anchor
    if (current !== el) {
      const anchor = stableXPathAnchor(current)
      if (anchor) {
        // Prepend relative path from anchor down to el
        parts.unshift(anchor)
        break
      }
    }

    const tag    = current.tagName.toLowerCase()
    const parent = current.parentElement
    if (!parent) break

    const sameTags = [...parent.children].filter(s => s.tagName === current!.tagName)
    const index    = sameTags.indexOf(current) + 1
    parts.unshift(sameTags.length === 1 ? tag : `${tag}[${index}]`)

    current = parent
  }

  // If we anchored on an ancestor, join with / between the anchor and the relative path
  const joined = parts.join("/")
  return joined.startsWith("//*") || joined.startsWith("//") ? joined : "/" + joined
}

// ── Public helper for other modules ──────────────────────────────────────────
export function getElementSelectors(el: Element): { css: string; xpath: string } {
  return { css: buildCSSSelector(el), xpath: buildXPath(el) }
}

// ── Handler ───────────────────────────────────────────────────────────────────

export function handleSelectorGet(
  action: { type: string; ref?: string }
): { success: boolean; data?: unknown; error?: string } {
  const { ref } = action
  if (!ref) return { success: false, error: "ref is required" }

  const el = resolveRef(ref)
  if (!el) return { success: false, error: `ref "${ref}" is stale or not found — re-read the tree` }

  const htmlEl = el as HTMLElement

  return {
    success: true,
    data: {
      ref,
      css:           buildCSSSelector(el),
      xpath:         buildXPath(el),
      id:            htmlEl.id || null,
      role:          el.getAttribute("role") || el.tagName.toLowerCase(),
      ariaLabel:     el.getAttribute("aria-label") || null,
      ariaDescribedBy: el.getAttribute("aria-describedby") || null,
      name:          el.getAttribute("name") || null,
      dataTestId:    el.getAttribute("data-testid") || el.getAttribute("data-test-id") || null,
      placeholder:   el.getAttribute("placeholder") || null,
      tag:           el.tagName.toLowerCase(),
      type:          el.getAttribute("type") || null,
      text:          (htmlEl.innerText || htmlEl.textContent || "").trim().slice(0, 120) || null,
    }
  }
}

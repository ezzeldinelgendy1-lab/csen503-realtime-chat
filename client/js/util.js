/**
 * client/js/util.js — Small helpers used by the client.
 * Owner: Person 3 (client)
 */

/**
 * Random id (32 hex chars) for message clientIds and the HTTP tab id.
 * We use crypto.getRandomValues because crypto.randomUUID() only exists on HTTPS pages,
 * and phones open our app over plain http://<laptop-ip>.
 */
export function newId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Creates a DOM element. Text is set with textContent, so user text is never parsed as HTML. */
export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

export function formatTime(ms) {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/** Reads JSON from localStorage; returns `fallback` if missing or unreadable. */
export function loadJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw == null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function saveJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage full or blocked: the app still works, it just won't remember this */
  }
}

const TEXT_LIMIT = 12000;
const ELEMENT_LIMIT = 80;
const ACTION_SETTLE_DELAY_MS = 350;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isVisible(element) {
  const style = window.getComputedStyle(element);
  if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function textOf(element, limit = 300) {
  return (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim().slice(0, limit);
}

function labelFor(element) {
  const aria = element.getAttribute("aria-label");
  if (aria) return aria.slice(0, 300);
  const labelledBy = element.getAttribute("aria-labelledby");
  if (labelledBy) {
    const label = labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent || "").join(" ").trim();
    if (label) return label.slice(0, 300);
  }
  if (element.id) {
    const label = document.querySelector(`label[for="${CSS.escape(element.id)}"]`);
    if (label?.textContent) return label.textContent.replace(/\s+/g, " ").trim().slice(0, 300);
  }
  return element.getAttribute("title")?.slice(0, 300) || element.getAttribute("placeholder")?.slice(0, 300) || undefined;
}

function isSensitive(element) {
  const inputType = (element.getAttribute("type") || "").toLowerCase();
  const sensitiveText = [
    element.getAttribute("name"),
    element.id,
    element.getAttribute("autocomplete"),
    element.getAttribute("aria-label"),
    element.getAttribute("placeholder"),
    element.getAttribute("data-testid"),
  ].filter(Boolean).join(" ").toLowerCase();
  return element.hidden
    || inputType === "hidden"
    || inputType === "password"
    || /password|passwd|passcode|credit|card|cc-|cc_|cvv|cvc|token|secret|otp|2fa|mfa|auth|verification/.test(sensitiveText);
}

function elementIdFor(element, index) {
  if (element.id) return `id:${element.id}`;
  const tag = element.tagName.toLowerCase();
  const label = labelFor(element) || textOf(element, 80);
  return `${tag}:${index}:${label.slice(0, 50)}`;
}

function selectorFor(element) {
  if (element.id) return `#${CSS.escape(element.id)}`;
  const parts = [];
  let current = element;
  while (current && current.nodeType === Node.ELEMENT_NODE && parts.length < 4) {
    const tag = current.tagName.toLowerCase();
    const parent = current.parentElement;
    if (!parent) {
      parts.unshift(tag);
      break;
    }
    const siblings = Array.from(parent.children).filter((item) => item.tagName === current.tagName);
    const index = siblings.indexOf(current) + 1;
    parts.unshift(siblings.length > 1 ? `${tag}:nth-of-type(${index})` : tag);
    current = parent;
  }
  return parts.join(" > ").slice(0, 500);
}

function boundsFor(element) {
  const rect = element.getBoundingClientRect();
  return {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

function buildElementIndex() {
  const selector = "a,button,input,textarea,select,[role='button'],[role='link'],[contenteditable='true']";
  const byId = new Map();
  const elements = Array.from(document.querySelectorAll(selector)).filter(isVisible).slice(0, ELEMENT_LIMIT);
  const summaries = elements.map((element, index) => {
    const tagName = element.tagName.toLowerCase();
    const sensitive = isSensitive(element);
    const elementId = elementIdFor(element, index);
    byId.set(elementId, element);
    return {
      elementId,
      tagName,
      role: element.getAttribute("role") || undefined,
      label: labelFor(element),
      text: sensitive ? undefined : textOf(element),
      inputType: element.getAttribute("type") || undefined,
      href: tagName === "a" ? element.href : undefined,
      isSensitive: sensitive,
      bounds: boundsFor(element),
      selector: selectorFor(element),
    };
  });
  return { summaries, byId };
}

function collectElements() {
  return buildElementIndex().summaries;
}

function collectSnapshot(elementIndex = buildElementIndex()) {
  const visibleText = (document.body?.innerText || "").replace(/\s+/g, " ").trim().slice(0, TEXT_LIMIT);
  const selection = window.getSelection()?.toString().slice(0, 4000) || undefined;
  return {
    tab: { url: location.href, title: document.title, origin: location.origin },
    capturedAt: new Date().toISOString(),
    visibleText,
    selection,
    focusedElementId: document.activeElement ? elementIdFor(document.activeElement, 0) : undefined,
    elements: elementIndex.summaries,
    viewport: {
      width: window.innerWidth,
      height: window.innerHeight,
      deviceScaleFactor: window.devicePixelRatio || 1,
      scrollX: window.scrollX || 0,
      scrollY: window.scrollY || 0,
    },
    captureMode: "dom",
    warnings: ["Snapshot excludes password/payment/token-like field values and hidden fields."],
  };
}

function findElement(elementId, elementIndex) {
  if (!elementId) return null;
  if (elementIndex.byId.has(elementId)) return elementIndex.byId.get(elementId);
  if (elementId.startsWith("id:")) {
    const element = document.getElementById(elementId.slice(3));
    return element && isVisible(element) ? element : null;
  }
  return null;
}

async function executeCommand(command) {
  if (command.type === "navigate") {
    location.href = command.url;
    await delay(ACTION_SETTLE_DELAY_MS);
    return { ok: true, message: "Navigation started", snapshot: collectSnapshot() };
  }
  if (command.type === "scroll") {
    window.scrollBy(command.deltaX || 0, command.deltaY || 600);
    await delay(ACTION_SETTLE_DELAY_MS);
    return { ok: true, message: "Scrolled", snapshot: collectSnapshot() };
  }

  const elementIndex = buildElementIndex();
  const element = findElement(command.elementId, elementIndex);
  if (!element) return { ok: false, message: "Element not found", snapshot: collectSnapshot(elementIndex) };
  if (isSensitive(element)) return { ok: false, message: "Refused to operate on sensitive field", snapshot: collectSnapshot(elementIndex) };

  if (command.type === "click") {
    element.click();
    await delay(ACTION_SETTLE_DELAY_MS);
    return { ok: true, message: "Clicked", snapshot: collectSnapshot() };
  }
  if (command.type === "type") {
    element.focus();
    if ("value" in element) {
      element.value = command.text || "";
      element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: command.text || "" }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
    } else {
      element.textContent = command.text || "";
      element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: command.text || "" }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
    }
    await delay(ACTION_SETTLE_DELAY_MS);
    return { ok: true, message: "Typed", snapshot: collectSnapshot() };
  }
  return { ok: false, message: "Unsupported command", snapshot: collectSnapshot(elementIndex) };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "YPI_COLLECT_SNAPSHOT") {
    sendResponse({ ok: true, snapshot: collectSnapshot() });
  }
  if (message?.type === "YPI_EXECUTE_COMMAND") {
    executeCommand(message.command)
      .then((result) => sendResponse({ ok: true, result }))
      .catch((error) => sendResponse({ ok: false, result: { ok: false, message: String(error), snapshot: collectSnapshot() } }));
  }
  return true;
});

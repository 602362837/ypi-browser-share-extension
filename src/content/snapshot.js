const TEXT_LIMIT = 12000;
const ELEMENT_LIMIT = 80;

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
  const name = `${element.getAttribute("name") || ""} ${element.id || ""} ${element.getAttribute("autocomplete") || ""}`.toLowerCase();
  return inputType === "password" || /password|passwd|credit|card|cvv|cvc|token|secret|otp|2fa/.test(name);
}

function elementIdFor(element, index) {
  if (element.id) return `id:${element.id}`;
  const tag = element.tagName.toLowerCase();
  const label = labelFor(element) || textOf(element, 80);
  return `${tag}:${index}:${label.slice(0, 50)}`;
}

function collectElements() {
  const selector = "a,button,input,textarea,select,[role='button'],[role='link'],[contenteditable='true']";
  return Array.from(document.querySelectorAll(selector)).filter(isVisible).slice(0, ELEMENT_LIMIT).map((element, index) => {
    const tagName = element.tagName.toLowerCase();
    const sensitive = isSensitive(element);
    return {
      elementId: elementIdFor(element, index),
      tagName,
      role: element.getAttribute("role") || undefined,
      label: labelFor(element),
      text: sensitive ? undefined : textOf(element),
      inputType: element.getAttribute("type") || undefined,
      href: tagName === "a" ? element.href : undefined,
      isSensitive: sensitive,
    };
  });
}

function collectSnapshot() {
  const visibleText = (document.body?.innerText || "").replace(/\s+/g, " ").trim().slice(0, TEXT_LIMIT);
  const selection = window.getSelection()?.toString().slice(0, 4000) || undefined;
  return {
    tab: { url: location.href, title: document.title, origin: location.origin },
    capturedAt: new Date().toISOString(),
    visibleText,
    selection,
    focusedElementId: document.activeElement ? elementIdFor(document.activeElement, 0) : undefined,
    elements: collectElements(),
    warnings: ["Snapshot excludes password/payment/token-like field values and hidden fields."],
  };
}

function findElement(elementId) {
  if (!elementId) return null;
  if (elementId.startsWith("id:")) return document.getElementById(elementId.slice(3));
  return collectElements().map((summary) => summary.elementId).indexOf(elementId) >= 0
    ? Array.from(document.querySelectorAll("a,button,input,textarea,select,[role='button'],[role='link'],[contenteditable='true']")).filter(isVisible)[collectElements().findIndex((summary) => summary.elementId === elementId)]
    : null;
}

function executeCommand(command) {
  if (command.type === "navigate") {
    location.href = command.url;
    return { ok: true, message: "Navigation started", snapshot: collectSnapshot() };
  }
  if (command.type === "scroll") {
    window.scrollBy(command.deltaX || 0, command.deltaY || 600);
    return { ok: true, message: "Scrolled", snapshot: collectSnapshot() };
  }
  const element = findElement(command.elementId);
  if (!element) return { ok: false, message: "Element not found", snapshot: collectSnapshot() };
  if (isSensitive(element)) return { ok: false, message: "Refused to operate on sensitive field", snapshot: collectSnapshot() };
  if (command.type === "click") {
    element.click();
    return { ok: true, message: "Clicked", snapshot: collectSnapshot() };
  }
  if (command.type === "type") {
    element.focus();
    if ("value" in element) {
      element.value = command.text || "";
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
    } else {
      element.textContent = command.text || "";
      element.dispatchEvent(new Event("input", { bubbles: true }));
    }
    return { ok: true, message: "Typed", snapshot: collectSnapshot() };
  }
  return { ok: false, message: "Unsupported command", snapshot: collectSnapshot() };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "YPI_COLLECT_SNAPSHOT") {
    sendResponse({ ok: true, snapshot: collectSnapshot() });
  }
  if (message?.type === "YPI_EXECUTE_COMMAND") {
    sendResponse({ ok: true, result: executeCommand(message.command) });
  }
  return true;
});

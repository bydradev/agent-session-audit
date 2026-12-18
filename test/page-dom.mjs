// A minimal DOM, enough to run the report page's script in Node and read
// what it rendered. Not a browser: it checks the script's data handling, the
// text it writes and that it only builds nodes (no HTML parsing exists here).

import vm from "node:vm";

const DATA_OPEN = '<script type="application/json" id="audit-data">';

class TextNode {
  constructor(text) {
    this.nodeType = 3;
    this.data = String(text);
    this.parentNode = null;
  }
  get textContent() {
    return this.data;
  }
}

class Element {
  constructor(tagName, namespace = null) {
    this.nodeType = 1;
    this.tagName = tagName;
    this.namespace = namespace;
    this.childNodes = [];
    this.attributes = new Map();
    this.listeners = {};
    this.style = { cssText: "" };
    this.parentNode = null;
    this.clientWidth = 1000;
    this.offsetWidth = 120;
    const element = this;
    this.classList = {
      add: (name) => element.setAttribute("class", [...element.classes(), name].join(" ")),
      remove: (name) => element.setAttribute("class", element.classes().filter((item) => item !== name).join(" ")),
      contains: (name) => element.classes().includes(name),
    };
  }
  classes() {
    return (this.attributes.get("class") ?? "").split(/\s+/).filter(Boolean);
  }
  get children() {
    return this.childNodes.filter((node) => node.nodeType === 1);
  }
  get id() {
    return this.attributes.get("id") ?? "";
  }
  get dataset() {
    const data = {};
    for (const [name, value] of this.attributes) {
      if (name.startsWith("data-")) {
        data[name.slice(5).replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase())] = value;
      }
    }
    return data;
  }
  appendChild(node) {
    // A browser throws on anything that is not a node, so does this.
    if (!(node instanceof Element) && !(node instanceof TextNode)) {
      throw new TypeError(`appendChild: ${typeof node} is not a node`);
    }
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }
  set textContent(value) {
    this.childNodes = [];
    const text = value === null || value === undefined ? "" : String(value);
    if (text) this.appendChild(new TextNode(text));
  }
  get textContent() {
    return this.childNodes.map((node) => node.textContent).join("");
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  addEventListener(type, listener) {
    (this.listeners[type] ??= []).push(listener);
  }
  dispatch(type, event = {}) {
    for (const listener of this.listeners[type] ?? []) {
      listener({ preventDefault() {}, clientX: 10, clientY: 10, key: "Enter", ...event });
    }
  }
  scrollIntoView() {}
}

/** Every element below `root` (depth first), including `root`. */
export function elements(root) {
  const out = [root];
  for (const child of root.children) out.push(...elements(child));
  return out;
}

/** The `<script>` elements in an HTML string, as { attributes, body }. */
export function scriptElements(html) {
  const found = [];
  const pattern = /<script\b([^>]*)>([\s\S]*?)<\/script\b[^>]*>/gi;
  let match;
  while ((match = pattern.exec(html))) found.push({ attributes: match[1].trim(), body: match[2] });
  return found;
}

/** The embedded JSON text and the page script of a generated report. */
export function pageParts(html) {
  const start = html.indexOf(DATA_OPEN);
  if (start === -1 || html.indexOf(DATA_OPEN, start + 1) !== -1) throw new Error("expected one audit-data block");
  const scripts = scriptElements(html);
  const data = scripts.find((script) => script.attributes === 'type="application/json" id="audit-data"');
  const page = scripts.filter((script) => script.attributes === "");
  if (!data || page.length !== 1) throw new Error("expected one data block and one page script");
  return { json: data.body, script: page[0].body };
}

/**
 * Run the page script against the shim. Returns the rendered app element,
 * the window's listeners and a lookup by id.
 */
export function renderPage(html, { width = 1000 } = {}) {
  const { json, script } = pageParts(html);
  const app = new Element("div");
  app.setAttribute("id", "app");
  app.clientWidth = width;
  const tip = new Element("div");
  tip.setAttribute("id", "tip");
  const dataElement = { textContent: json };
  const windowListeners = {};
  const document = {
    createElement: (tag) => new Element(tag),
    createElementNS: (namespace, tag) => new Element(tag, namespace),
    createTextNode: (text) => new TextNode(text),
    getElementById(id) {
      if (id === "audit-data") return dataElement;
      if (id === "tip") return tip;
      return elements(app).find((element) => element.id === id) ?? null;
    },
  };
  const window = {
    innerWidth: width,
    addEventListener: (type, listener) => (windowListeners[type] ??= []).push(listener),
  };
  const context = vm.createContext({
    document,
    window,
    Intl,
    setTimeout: () => 0,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
  });
  vm.runInContext(script, context, { filename: "report-page.js" });
  return { app, tip, document, windowListeners };
}

/** Elements matching a tag and, optionally, a class. */
export function select(root, tag, className) {
  return elements(root).filter(
    (element) => element.tagName === tag && (!className || element.classes().includes(className)),
  );
}

export function textOf(root) {
  return root.textContent;
}

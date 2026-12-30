// What both pages use.

export const main = document.getElementById("main");

// Text that the AI wrote only ever becomes text, never HTML.
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === false) continue;
    if (name === "class") node.className = value;
    else if (name.startsWith("on")) node.addEventListener(name.slice(2), value);
    else node.setAttribute(name, value === true ? "" : value);
  }
  node.append(...children);
  return node;
}

export async function call(path, options) {
  const answer = await fetch(path, options);
  if (answer.status === 204) return null;
  const data = await answer.json().catch(() => ({ message: `Status ${answer.status}` }));
  if (!answer.ok) throw Object.assign(new Error(data.message), { status: answer.status });
  return data;
}

export const send = (method, path, body) => call(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export const fail = (error) => main.replaceChildren(el("p", { class: "bad" }, error.message));

export const logo = (title) => el("div", { class: "logo", "aria-hidden": "true" }, title.slice(0, 1));

export const nameOf = (name) => name.slice(0, 1).toUpperCase() + name.slice(1);

export function time(iso) {
  const at = new Date(iso);
  const today = at.toDateString() === new Date().toDateString();
  return at.toLocaleString([], today ? { timeStyle: "short" } : { dateStyle: "medium", timeStyle: "short" });
}

// A choice between a few values, as radio buttons.
export function choice(name, label, options, chosen) {
  return el("div", { class: "choice", role: "radiogroup", "aria-label": label }, ...options.map(([value, text]) =>
    el("label", { class: value }, el("input", { type: "radio", name, value, checked: value === chosen }), el("span", {}, text))));
}

// Invisible characters and those that reorder text are shown as their code, so that nothing hides.
const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb]|\udb40[\udc00-\udfff]/g;

export function visible(text) {
  const out = document.createDocumentFragment();
  let at = 0;
  for (const found of text.matchAll(HIDDEN)) {
    out.append(text.slice(at, found.index));
    out.append(el("mark", { title: "Invisible character" }, `U+${found[0].codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}`));
    at = found.index + found[0].length;
  }
  out.append(text.slice(at));
  return out;
}

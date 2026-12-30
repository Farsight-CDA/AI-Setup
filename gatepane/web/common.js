// What all pages use.

import { sign } from "/key.js";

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

const ICONS = {
  key: '<rect x="8" y="8" width="8" height="14" rx="2.5"/><path d="M9.8 8V2.5h4.4V8"/><circle cx="12" cy="14.5" r="1.8"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
};

export function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = ICONS[name];
  return svg;
}

export async function call(path, options) {
  const answer = await fetch(path, options);
  if (answer.status === 204) return null;
  const data = await answer.json().catch(() => ({ message: `Status ${answer.status}` }));
  if (answer.status === 401) {
    location.href = `/login?next=${encodeURIComponent(location.pathname)}`;
    // The page is about to go away, so nothing else should happen.
    return new Promise(() => {});
  }
  if (!answer.ok) throw Object.assign(new Error(data.message), { status: answer.status, data });
  return data;
}

// Sends a change. If Gatepane wants a security key for it, the person touches theirs, and it's sent again with the signature.
// `what` is what they see meanwhile.
export async function send(method, path, body, what = "") {
  const options = { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  try { return await call(path, options); } catch (error) {
    if (error.data?.error !== "confirmation_needed") throw error;
    const signed = await touch(what, () => sign(error.data));
    return call(path, { ...options, headers: { ...options.headers, "Gatepane-Confirmation": signed } });
  }
}

// Shows that the key has to be touched for as long as `ask` runs.
export async function touch(what, ask) {
  const dialog = el("dialog", { "aria-label": "Touch your YubiKey" }, el("div", { class: "middle" },
    el("div", { class: "rings" }, icon("key")), el("h1", {}, "Touch your YubiKey"), el("p", { class: "quiet" }, visible(what))));
  document.body.append(dialog);
  dialog.showModal();
  try { return await ask(); } finally { dialog.remove(); }
}

export const fail = (error) => main.replaceChildren(el("p", { class: "bad", role: "alert" }, error.message));

export const logo = (title, big) => el("div", { class: big ? "logo big" : "logo", "aria-hidden": "true" }, title.slice(0, 1).toUpperCase());

export const nameOf = (name) => name.slice(0, 1).toUpperCase() + name.slice(1);

export function time(iso) {
  const at = new Date(iso);
  const today = at.toDateString() === new Date().toDateString();
  return at.toLocaleString([], today ? { timeStyle: "short" } : { dateStyle: "medium", timeStyle: "short" });
}

// A choice between a few values, as radio buttons.
export function choice(name, label, options, chosen, full) {
  return el("div", { class: full ? "choice full" : "choice", role: "radiogroup", "aria-label": label }, ...options.map(([value, text]) =>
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

// The security keys of an account, for the account page and the management. `base` is where its API starts.
export async function keyRows(base, reload) {
  const { keys } = await call(`${base}/keys`);
  const problem = el("p", { class: "bad", role: "alert" });
  const run = async (button, change) => {
    button.disabled = true;
    problem.textContent = "";
    try { await change(); await reload(); } catch (error) { problem.textContent = error.message; button.disabled = false; }
  };
  const row = (key) => {
    const remove = el("button", { class: "button small", onclick: () => run(remove, () => send("DELETE", `${base}/keys/${key.id}`, {}, `Remove ${key.name}`)) }, "Remove");
    return el("div", { class: "row" }, icon("key"), el("div", {}, visible(key.name), el("small", {}, `Added ${time(key.added)}`)), keys.length > 1 ? remove : "");
  };
  const name = el("input", { type: "text", maxlength: "40", placeholder: "Name, e.g. Backup", "aria-label": "Name of the new key", required: true });
  const add = el("button", { class: "button go small" }, "Add");
  const form = el("form", { class: "row", onsubmit: (event) => {
    event.preventDefault();
    run(add, async () => {
      const start = await send("POST", `${base}/keys/start`, {}, "First one that you already use here");
      const { create } = await import("/key.js");
      const made = await touch("Now the new one", () => create(start));
      await send("POST", `${base}/keys`, { name: name.value, ...made });
    });
  } }, name, add);
  name.className = "grow";
  const open = el("button", { class: "button small", onclick: () => { offer.replaceWith(form); name.focus(); } }, "Add key");
  const offer = el("div", { class: "row" }, el("div", { class: "quiet" }, keys.length > 1 ? "" : "Keep a second key somewhere safe."), open);
  return [el("div", { class: "rows" }, ...keys.map(row), offer), problem];
}

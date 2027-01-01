// What all pages use.

import { sign } from "./key.js";
import type { ConfirmationNeeded, Key, NewKeyChallenge } from "./types.js";

export const main = document.getElementById("main")!;

type Props = Record<string, string | boolean | ((event: Event) => unknown)>;

// Text that the AI wrote only ever becomes text, never HTML.
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: (Node | string)[]) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === false) continue;
    if (typeof value === "function") node.addEventListener(name.slice(2), value);
    else node.setAttribute(name, value === true ? "" : value);
  }
  node.append(...children);
  return node;
}

const ICONS = {
  key: '<rect x="8" y="8" width="8" height="14" rx="2.5"/><path d="M9.8 8V2.5h4.4V8"/><circle cx="12" cy="14.5" r="1.8"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  check: '<path d="m4 12 5 5L20 6"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  ask: '<path d="M21 11a9 9 0 0 1-9 9H4l1-3a9 9 0 1 1 16-6ZM8 11l3 3 5-6"/>',
  block: '<circle cx="12" cy="12" r="9"/><path d="M6 6l12 12"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9 9a3 3 0 1 1 5 2.2l-2 1.6v1M12 17h.01"/>',
  more: '<path d="m9 6 6 6-6 6"/>',
  next: '<path d="M3 12h17m-6-6 6 6-6 6"/>',
  warning: '<path d="m12 3 10 17H2L12 3Zm0 6v5m0 3h.01"/>',
  note: '<path d="M10 4c1 6 2 7 8 8-6 1-7 2-8 8-1-6-2-7-8-8 6-1 7-2 8-8ZM19 2v5m-2.5-2.5h5M19 17v4m-2-2h4"/>',
  shield: '<path d="M12 2c3 2 5 3 9 3 0 9-2 13-9 17-7-4-9-8-9-17 4 0 6-1 9-3Z"/><path d="m8 12 3 3 5-6"/>',
};

export function icon(name: keyof typeof ICONS) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = ICONS[name];
  return svg;
}

// Why Gatepane refused something.
export class Refused extends Error {
  constructor(readonly status: number, readonly data: { error?: string; message: string }) { super(data.message); }
}

export const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function call<T>(path: string, options?: RequestInit): Promise<T> {
  const answer = await fetch(path, options);
  if (answer.status === 204) return null as T;
  const data = await answer.json().catch(() => ({ message: `Status ${answer.status}` }));
  if (answer.status === 401) {
    location.href = `/login?next=${encodeURIComponent(location.pathname)}`;
    // The page is about to go away, so nothing else should happen.
    return new Promise(() => {});
  }
  if (!answer.ok) throw new Refused(answer.status, data);
  return data;
}

// Sends a change. If an approval needs a security key, the person touches theirs, and it's sent again with the signature.
// `what` is what they see meanwhile.
export async function send<T>(method: string, path: string, body: object, what = ""): Promise<T> {
  const options = { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  try { return await call<T>(path, options); } catch (error) {
    if (!(error instanceof Refused) || error.data.error !== "confirmation_needed") throw error;
    const needed = error.data as unknown as ConfirmationNeeded;
    const signed = await touch(what, () => sign(needed));
    return call<T>(path, { ...options, headers: { ...options.headers, "Gatepane-Confirmation": signed } });
  }
}

// Shows that the key has to be touched for as long as `ask` runs.
export async function touch<T>(what: string, ask: () => Promise<T>) {
  const dialog = el("dialog", { "aria-label": "Touch your YubiKey" }, el("div", { class: "middle" },
    el("div", { class: "rings" }, icon("key")), el("h1", {}, "Touch your YubiKey"), el("p", { class: "quiet" }, visible(what))));
  document.body.append(dialog);
  dialog.showModal();
  try { return await ask(); } finally { dialog.remove(); }
}

export const fail = (error: unknown) => main.replaceChildren(el("p", { class: "bad", role: "alert" }, messageOf(error)));

export const logo = (title: string, big = false) => el("div", { class: big ? "logo big" : "logo", "aria-hidden": "true" }, title.slice(0, 1).toUpperCase());

export function serviceLogo(title: string, big = false) {
  const initial = logo(title, big);
  initial.classList.add(`tint-${title.toUpperCase().charCodeAt(0) % 3}`);
  return initial;
}

export const nameOf = (name: string) => name.slice(0, 1).toUpperCase() + name.slice(1);

export function time(iso: string | Date) {
  const at = new Date(iso);
  const today = at.toDateString() === new Date().toDateString();
  return at.toLocaleString([], today ? { timeStyle: "short" } : { dateStyle: "medium", timeStyle: "short" });
}

// A choice between a few values, as radio buttons.
export function choice(name: string, label: string, options: [value: string, text: string][], chosen: string, full = false) {
  return el("div", { class: full ? "choice full" : "choice", role: "radiogroup", "aria-label": label }, ...options.map(([value, text]) =>
    el("label", { class: value }, el("input", { type: "radio", name, value, checked: value === chosen }), el("span", {}, text))));
}

// Invisible characters and those that reorder text are shown as their code, so that nothing hides.
const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb]|\udb40[\udc00-\udfff]/g;

export function visible(text: string) {
  const out = document.createDocumentFragment();
  let at = 0;
  for (const found of text.matchAll(HIDDEN)) {
    out.append(text.slice(at, found.index));
    out.append(el("mark", { title: "Invisible character" }, `U+${found[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`));
    at = found.index + found[0].length;
  }
  out.append(text.slice(at));
  return out;
}

// The security keys of an account, for the account page and the management. `base` is where its API starts.
export async function keyRows(base: string, reload: () => Promise<unknown>) {
  const { keys } = await call<{ keys: Key[] }>(`${base}/keys`);
  const problem = el("p", { class: "bad", role: "alert" });
  const run = async (button: HTMLButtonElement, change: () => Promise<unknown>) => {
    button.disabled = true;
    problem.textContent = "";
    try { await change(); await reload(); } catch (error) { problem.textContent = messageOf(error); button.disabled = false; }
  };
  const row = (key: Key) => {
    const remove: HTMLButtonElement = el("button", { class: "button small", onclick: () => run(remove, () => send("DELETE", `${base}/keys/${key.id}`, {})) }, "Remove");
    return el("div", { class: "row" }, icon("key"), el("div", {}, visible(key.name), el("small", {}, `Added ${time(key.added)}`)), keys.length > 1 ? remove : "");
  };
  const name = el("input", { type: "text", maxlength: "40", placeholder: "Name, e.g. Backup", "aria-label": "Name of the new key", required: true });
  const add = el("button", { class: "button go small" }, "Add");
  const form = el("form", { class: "row", onsubmit: (event) => {
    event.preventDefault();
    run(add, async () => {
      const start = await send<NewKeyChallenge>("POST", `${base}/keys/start`, {});
      const { create } = await import("./key.js");
      const made = await touch("The new one. It asks for its PIN first.", () => create(start));
      await send("POST", `${base}/keys`, { name: name.value, ...made });
    });
  } }, name, add);
  name.className = "grow";
  const open = el("button", { class: "button small", onclick: () => { offer.replaceWith(form); name.focus(); } }, "Add key");
  const offer = el("div", { class: "row" }, el("div", { class: "quiet" }, keys.length > 1 ? "" : "Keep a second key somewhere safe."), open);
  return [el("div", { class: "rows" }, ...keys.map(row), offer), problem];
}

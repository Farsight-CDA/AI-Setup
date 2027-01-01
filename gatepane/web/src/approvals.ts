import { Refused, call, choice, el, fail, icon, logo, main, messageOf, nameOf, send, time, visible } from "./common.js";
import type { Body, Entry, Grant, ListEntry, Me, Request, WantedSecret } from "./types.js";

// What people decided. How the service answered is only for the AI.
const DECIDED: Record<string, string> = { denied: "Denied", expired: "Expired", withdrawn: "Withdrawn by the AI", cancelled: "Cancelled, the rules changed" };

const id = location.pathname.match(/^\/requests\/([a-z0-9]+)$/)?.[1];
const connection = document.getElementById("connection")!;
const waiting = new Map<string, ListEntry>();

// Only adds line breaks between the parts, so that numbers and texts stay exactly as they are sent.
function indentJson(text: string) {
  let out = "", depth = 0, inText = false;
  const line = () => "\n" + "  ".repeat(depth);
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inText) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inText = false;
    } else if (c === '"') { inText = true; out += c; }
    else if (/\s/.test(c)) continue;
    else if (c === "{" || c === "[") {
      const rest = text.slice(i + 1).match(/^\s*[}\]]/);
      if (rest) { out += c + rest[0].trim(); i += rest[0].length; }
      else { depth++; out += c + line(); }
    } else if (c === "}" || c === "]") { depth = Math.max(0, depth - 1); out += line() + c; }
    else if (c === ",") out += c + line();
    else if (c === ":") out += ": ";
    else out += c;
  }
  return out;
}

// Colors names, texts and other values. Every character stays, even if it isn't JSON after all.
function highlight(json: string) {
  if (json.length > 200_000) return visible(json);
  const out = document.createDocumentFragment();
  let at = 0;
  for (const found of json.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"(:?)|[^\s{}[\],:"]+/g)) {
    const kind = found[1] ? "name" : found[0][0] === '"' ? "string" : "value";
    out.append(visible(json.slice(at, found.index)), el("span", { class: kind }, visible(found[0])));
    at = found.index + found[0].length;
  }
  out.append(visible(json.slice(at)));
  return out;
}

function copyButton(text: string) {
  const button: HTMLButtonElement = el("button", { class: "button small", onclick: async () => {
    try { await navigator.clipboard.writeText(text); button.textContent = "Copied"; } catch { button.textContent = "Can't copy"; }
    setTimeout(() => { button.textContent = "Copy"; }, 2000);
  } }, "Copy");
  return button;
}

function size(bytes: number) {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const said = (note: string | null) => (note ? [el("div", { class: "said" }, el("small", {}, "The AI says"), el("p", { class: "text" }, visible(note)))] : []);

const from = (entry: ListEntry) => el("div", { class: "from" }, logo(entry.service_title), `${nameOf(entry.service_title)}, ${time(entry.created_at)}`,
  entry.strict ? el("span", { class: "needs" }, icon("key"), "YubiKey") : "");

// All that wait

const grants = el("div", { class: "page" });
grants.style.padding = "0";

function drawList() {
  const all = [...waiting.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
  document.title = all.length ? `(${all.length}) Gatepane` : "Gatepane";
  main.replaceChildren(
    ...(all.length ? [el("h1", {}, all.length === 1 ? "1 request needs your approval" : `${all.length} requests need your approval`)]
      : [el("div", { class: "card nothing" }, el("h1", {}, "Nothing to approve"), el("p", { class: "quiet" }, "New requests appear here by themselves."))]),
    ...all.map((entry) => el("a", { class: "card", href: `/requests/${entry.id}` }, from(entry), el("h3", {}, visible(entry.summary)), ...said(entry.note))),
    grants);
}

async function loadGrants() {
  const all = (await call<{ grants: Grant[] }>("/api/grants")).grants;
  const row = (grant: Grant) => {
    const revoke: HTMLButtonElement = el("button", { class: "button small", onclick: async () => {
      revoke.disabled = true;
      try { await send("DELETE", `/api/grants/${grant.source}/${encodeURIComponent(grant.entry)}`, {}); } catch (error) { if (!(error instanceof Refused) || error.status !== 404) return fail(error); }
      loadGrants().catch(fail);
    } }, "Revoke");
    return el("div", { class: "row" }, el("div", {}, visible(grant.name), el("small", {}, `Until ${time(grant.until)}`)), revoke);
  };
  grants.replaceChildren(...(all.length ? [el("h2", {}, "Secrets the AI can use"), el("div", { class: "rows" }, ...all.map(row))] : []));
}

// One request

const note = el("div");
const head = el("div");
const bar = el("div", { class: "bar", role: "region", "aria-label": "Decision" });
let shown: Entry | null = null;

function content(body: Body) {
  if (body.files.length || body.fields.length) {
    return [
      el("div", { class: "rows" }, ...body.files.map((file, i) => el("div", { class: "row" },
        el("div", {}, visible(file.name || "(no name)"), el("small", {}, visible(file.content_type || "no type"), `, ${size(file.size)}`)),
        el("a", { class: "button small", href: `/api/requests/${id}/files/${i}` }, "Download")))),
      ...body.fields.map(([name, text]) => el("pre", {}, visible(name), ": ", visible(text))),
    ];
  }
  if (body.text === null) return [el("p", {}, "This isn't text. ", el("a", { href: `/api/requests/${id}/body` }, `Download it (${size(body.size)})`), " to look at it.")];
  const json = /^application\/([^;]*\+)?json/i.test(body.content_type ?? "");
  return [el("pre", {}, json ? highlight(indentJson(body.text)) : visible(body.text))];
}

async function decide(entry: Entry, what: "approve" | "deny", body: object) {
  for (const button of bar.querySelectorAll("button")) button.disabled = true;
  try { await send("POST", `/api/requests/${id}/${what}`, body, entry.summary); } catch (error) {
    // Somebody else was faster, or it expired.
    if (error instanceof Refused && error.status === 409) return loadOne();
    drawChoice(entry);
    bar.prepend(el("p", { class: "bad grow", role: "alert" }, messageOf(error)));
    return;
  }
  location.href = "/";
}

function drawChoice(entry: Entry) {
  const approve = () => decide(entry, "approve", entry.secret ? { for: main.querySelector<HTMLInputElement>("[name=for]:checked")!.value } : {}).catch(fail);
  bar.replaceChildren(
    el("button", { class: "button plain", onclick: () => decide(entry, "deny", {}).catch(fail) }, "Deny"),
    el("button", { class: entry.strict ? "button key" : "button go", onclick: approve }, ...(entry.strict ? [icon("key"), "Approve with YubiKey"] : ["Approve"])));
}

function drawDecided(state: string) {
  bar.replaceChildren(el("p", { class: "grow", role: "status" }, DECIDED[state] ?? "Approved"), el("a", { class: "button", href: "/" }, "All requests"));
}

async function loadOne() {
  let entry: Entry;
  try { entry = await call<Entry>(`/api/requests/${id}`); } catch (error) {
    if (!(error instanceof Refused) || error.status !== 404) throw error;
    main.replaceChildren(el("div", { class: "nothing" }, el("h1", {}, "This request doesn't exist anymore"),
      el("p", { class: "quiet" }, "It was decided more than an hour ago, or Gatepane was restarted."), el("a", { class: "button", href: "/" }, "All requests")));
    return;
  }
  const before = shown;
  shown = entry;
  head.replaceChildren(from(entry));
  note.replaceChildren(...said(entry.note));
  if (entry.secret) drawFields(entry.secret);
  if (entry.state === before?.state && entry.strict === before.strict) return;
  document.title = `${entry.summary} – Gatepane`;
  if (entry.state === "waiting") drawChoice(entry); else drawDecided(entry.state);
  if (before) return;
  main.replaceChildren(
    el("a", { class: "quiet small", href: "/" }, "← All requests"),
    head,
    el("h1", {}, visible(entry.summary)),
    note,
    entry.details ? el("p", {}, entry.details) : "",
    ...(entry.request ? requestParts(entry.request) : secretParts(entry)),
    bar);
}

const fieldList = el("div", { class: "rows" });

function drawFields({ fields, asked }: WantedSecret) {
  fieldList.replaceChildren(...fields.map((field) => el("div", { class: "row" }, el("div", {}, visible(field)), asked.includes(field) ? el("span", { class: "quiet small" }, "Asked for this") : "")));
}

const secretParts = (entry: Entry) => [
  el("h2", {}, "What the AI in your devbox can read"), fieldList,
  ...(entry.state === "waiting" ? [el("h2", {}, "For how long?"), choice("for", "How long the AI may use it", [["hour", "1 hour"], ["day", "1 day"]], "hour", true)] : []),
];

const requestParts = (request: Request) => [
  el("div", { class: "title" }, el("h2", {}, "What will be sent"), request.body?.text ? copyButton(request.body.text) : ""),
  el("pre", {}, request.method, " ", visible(request.url)),
  ...(request.body ? content(request.body) : []),
  el("details", {}, el("summary", { class: "quiet" }, "Headers"),
    el("pre", {}, ...request.headers.flatMap(([name, value]) => [visible(name), ": ", visible(value), "\n"])),
    el("p", { class: "quiet small" }, "Gatepane adds the key when it sends the request.")),
];

// Start

async function loadList() {
  const { requests } = await call<{ requests: ListEntry[] }>("/api/requests?state=waiting");
  waiting.clear();
  for (const entry of requests) waiting.set(entry.id, entry);
  drawList();
  await loadGrants();
}

const load = () => (id ? loadOne() : loadList()).catch(fail);

function watch() {
  const events = new EventSource("/api/events");
  events.addEventListener("request", (event) => {
    const entry: ListEntry = JSON.parse(event.data);
    if (id) { if (entry.id === id) loadOne().catch(fail); return; }
    if (entry.state === "waiting") waiting.set(entry.id, entry); else waiting.delete(entry.id);
    drawList();
  });
  events.addEventListener("open", () => { connection.textContent = ""; load(); });
  events.addEventListener("error", () => { connection.textContent = "Not connected, trying again…"; });
}

try {
  const me = await call<Me>("/api/me");
  const account = document.getElementById("account")!;
  account.textContent = me.title;
  account.hidden = false;
  await load();
  watch();
} catch (error) { fail(error); }

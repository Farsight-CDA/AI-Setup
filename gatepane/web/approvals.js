import { call, choice, el, fail, icon, logo, main, nameOf, send, time, visible } from "/common.js";

// What people decided. How the service answered is only for the AI.
const DECIDED = { denied: "Denied", expired: "Expired", withdrawn: "Withdrawn by the AI" };

const id = location.pathname.match(/^\/requests\/([a-z0-9]+)$/)?.[1];
const connection = document.getElementById("connection");
const waiting = new Map();

// Only adds line breaks between the parts, so that numbers and texts stay exactly as they are sent.
function indentJson(text) {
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
function highlight(json) {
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

function copyButton(text) {
  const button = el("button", { class: "button small", onclick: async () => {
    try { await navigator.clipboard.writeText(text); button.textContent = "Copied"; } catch { button.textContent = "Can't copy"; }
    setTimeout(() => { button.textContent = "Copy"; }, 2000);
  } }, "Copy");
  return button;
}

function size(bytes) {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const said = (note) => (note ? [el("div", { class: "said" }, el("small", {}, "The AI says"), el("p", { class: "text" }, visible(note)))] : []);

const from = (entry) => el("div", { class: "from" }, logo(entry.service_title), `${nameOf(entry.service_title)}, ${time(entry.created_at)}`,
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
  const all = (await call("/api/grants")).grants;
  const row = (grant) => {
    const revoke = el("button", { class: "button small", onclick: async () => {
      revoke.disabled = true;
      try { await send("DELETE", `/api/grants/${grant.source}/${encodeURIComponent(grant.entry)}`, {}); } catch (error) { if (error.status !== 404) return fail(error); }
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
let shown = null;

function content(body) {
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

async function decide(what, body) {
  for (const button of bar.querySelectorAll("button")) button.disabled = true;
  try { await send("POST", `/api/requests/${id}/${what}`, body, shown.summary); } catch (error) {
    // Somebody else was faster, or it expired.
    if (error.status === 409) return loadOne();
    drawChoice();
    bar.prepend(el("p", { class: "bad grow", role: "alert" }, error.message));
    return;
  }
  location.href = "/";
}

function drawChoice() {
  const approve = () => decide("approve", shown.secret ? { for: main.querySelector("[name=for]:checked").value } : {}).catch(fail);
  bar.replaceChildren(
    el("button", { class: "button plain", onclick: () => decide("deny", {}).catch(fail) }, "Deny"),
    el("button", { class: shown.strict ? "button key" : "button go", onclick: approve }, ...(shown.strict ? [icon("key"), "Approve with YubiKey"] : ["Approve"])));
}

function drawDecided(state) {
  bar.replaceChildren(el("p", { class: "grow", role: "status" }, DECIDED[state] ?? "Approved"), el("a", { class: "button", href: "/" }, "All requests"));
}

async function loadOne() {
  let entry;
  try { entry = await call(`/api/requests/${id}`); } catch (error) {
    if (error.status !== 404) throw error;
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
  if (entry.state === "waiting") drawChoice(); else drawDecided(entry.state);
  if (before) return;
  main.replaceChildren(
    el("a", { class: "quiet small", href: "/" }, "← All requests"),
    head,
    el("h1", {}, visible(entry.summary)),
    note,
    entry.details ? el("p", {}, entry.details) : "",
    ...(entry.secret ? secretParts(entry) : requestParts(entry.request)),
    bar);
}

const fieldList = el("div", { class: "rows" });

function drawFields({ fields, asked }) {
  fieldList.replaceChildren(...fields.map((field) => el("div", { class: "row" }, el("div", {}, visible(field)), asked.includes(field) ? el("span", { class: "quiet small" }, "Asked for this") : "")));
}

const secretParts = (entry) => [
  el("h2", {}, "What the AI in your devbox can read"), fieldList,
  ...(entry.state === "waiting" ? [el("h2", {}, "For how long?"), choice("for", "How long the AI may use it", [["hour", "1 hour"], ["day", "1 day"]], "hour", true)] : []),
];

const requestParts = (request) => [
  el("div", { class: "title" }, el("h2", {}, "What will be sent"), request.body?.text ? copyButton(request.body.text) : ""),
  el("pre", {}, request.method, " ", visible(request.url)),
  ...(request.body ? content(request.body) : []),
  el("details", {}, el("summary", { class: "quiet" }, "Headers"),
    el("pre", {}, ...request.headers.flatMap(([name, value]) => [visible(name), ": ", visible(value), "\n"])),
    el("p", { class: "quiet small" }, "Gatepane adds the key when it sends the request.")),
];

// Start

async function loadList() {
  const { requests } = await call("/api/requests?state=waiting");
  waiting.clear();
  for (const entry of requests) waiting.set(entry.id, entry);
  drawList();
  await loadGrants();
}

const load = () => (id ? loadOne() : loadList()).catch(fail);

function watch() {
  const events = new EventSource("/api/events");
  events.addEventListener("request", (event) => {
    const entry = JSON.parse(event.data);
    if (id) { if (entry.id === id) loadOne().catch(fail); return; }
    if (entry.state === "waiting") waiting.set(entry.id, entry); else waiting.delete(entry.id);
    drawList();
  });
  events.addEventListener("open", () => { connection.textContent = ""; load(); });
  events.addEventListener("error", () => { connection.textContent = "Not connected, trying again…"; });
}

try {
  const me = await call("/api/me");
  const account = document.getElementById("account");
  account.textContent = me.title;
  account.hidden = false;
  await load();
  watch();
} catch (error) { fail(error); }

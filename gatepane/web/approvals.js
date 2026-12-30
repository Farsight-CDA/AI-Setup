import { call, choice, el, fail, logo, main, nameOf, send, time, visible } from "/common.js";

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
  const button = el("button", { class: "small", onclick: async () => {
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

const said = (note) => (note ? [el("div", { class: "said" }, el("p", { class: "quiet" }, "The AI says"), el("p", { class: "text" }, visible(note)))] : []);

// All that wait

function drawList() {
  const all = [...waiting.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
  document.title = all.length ? `(${all.length}) Gatepane` : "Gatepane";
  if (!all.length) {
    main.replaceChildren(el("div", { class: "nothing" }, el("h1", {}, "Nothing to approve"), el("p", { class: "quiet" }, "New requests appear here by themselves.")));
    return;
  }
  main.replaceChildren(
    el("h1", {}, all.length === 1 ? "1 request needs your approval" : `${all.length} requests need your approval`),
    ...all.map((entry) => el("a", { class: "panel card", href: `/requests/${entry.id}` },
      el("div", { class: "line" }, logo(nameOf(entry.service_title)),
        el("div", {}, el("h2", {}, visible(entry.summary)), el("p", { class: "quiet" }, `${nameOf(entry.service_title)}, ${time(entry.created_at)}`))),
      ...said(entry.note))));
}

// One request

const note = el("div");
const bar = el("div", { class: "bar", role: "region", "aria-label": "Decision" });
let shown = null;
let admin = false;

function content(body) {
  if (body.files.length || body.fields.length) {
    return [
      ...body.files.map((file, i) => el("div", { class: "file" },
        el("div", {}, el("p", {}, visible(file.name || "(no name)")), el("p", { class: "quiet" }, visible(file.content_type || "no type"), `, ${size(file.size)}`)),
        el("a", { class: "button small", href: `/api/requests/${id}/files/${i}` }, "Download"))),
      ...body.fields.map(([name, text]) => el("pre", {}, visible(name), ": ", visible(text))),
    ];
  }
  if (body.text === null) return [el("p", {}, "This isn't text. ", el("a", { href: `/api/requests/${id}/body` }, `Download it (${size(body.size)})`), " to look at it.")];
  const json = /^application\/([^;]*\+)?json/i.test(body.content_type ?? "");
  return [el("pre", {}, json ? highlight(indentJson(body.text)) : visible(body.text))];
}

async function decide(what, body) {
  for (const button of bar.querySelectorAll("button")) button.disabled = true;
  try { await send("POST", `/api/requests/${id}/${what}`, body); } catch (error) {
    // Somebody else was faster, or it expired.
    if (error.status === 409) return loadOne();
    drawChoice();
    bar.firstChild.prepend(el("p", { class: "bad grow", role: "alert" }, error.message));
    return;
  }
  location.href = "/";
}

function drawChoice() {
  const spans = [["hour", "1 hour"], ["day", "1 day"], ...(admin ? [["always", "Always"]] : [])];
  const span = shown.secret ? choice("for", "How long the AI may use it", spans, "hour") : "";
  const approve = () => decide("approve", span ? { for: span.querySelector(":checked").value } : {}).catch(fail);
  bar.replaceChildren(el("div", {}, span,
    el("button", { class: "bad", onclick: drawDeny }, "Deny"),
    el("button", { class: "go", onclick: approve }, "Approve")));
}

function drawDeny() {
  const reason = el("input", { class: "grow", maxlength: "500", placeholder: "What should the AI know? (optional)", "aria-label": "Reason for the AI, optional" });
  bar.replaceChildren(el("form", { onsubmit: (event) => { event.preventDefault(); decide("deny", { reason: reason.value }).catch(fail); } },
    reason, el("button", { type: "button", onclick: drawChoice }, "Cancel"), el("button", { class: "bad" }, "Deny")));
  reason.focus();
}

function drawDecided(state) {
  bar.replaceChildren(el("div", {}, el("p", { class: "grow", role: "status" }, DECIDED[state] ?? "Approved"), el("a", { class: "button", href: "/" }, "All requests")));
}

async function loadOne() {
  let entry;
  try { entry = await call(`/api/requests/${id}`); } catch (error) {
    if (error.status !== 404) throw error;
    main.replaceChildren(el("div", { class: "nothing" }, el("h1", {}, "This request doesn't exist anymore"),
      el("p", { class: "quiet" }, "It was decided more than an hour ago, or Gatepane was restarted."), el("a", { class: "button", href: "/" }, "All requests")));
    return;
  }
  const before = shown?.state;
  shown = entry;
  note.replaceChildren(...said(entry.note));
  if (entry.secret) drawFields(entry.secret);
  if (entry.state === before) return;
  document.title = `${entry.summary} – Gatepane`;
  if (entry.state === "waiting") drawChoice(); else drawDecided(entry.state);
  if (before) return;
  main.replaceChildren(
    el("p", {}, el("a", { class: "quiet", href: "/" }, "← All requests")),
    el("h1", {}, visible(entry.summary)),
    el("p", { class: "quiet" }, `${nameOf(entry.service_title)}, ${time(entry.created_at)}`, entry.state === "waiting" ? `, expires ${time(entry.expires_at)}` : ""),
    note,
    entry.details ? el("p", {}, entry.details) : "",
    ...(entry.secret ? [secretPanel] : requestParts(entry.request)),
    bar);
}

const secretPanel = el("section", { class: "panel" });

function drawFields({ fields, asked }) {
  secretPanel.replaceChildren(el("h2", {}, "What the AI can read"),
    el("ul", {}, ...fields.map((field) => el("li", {}, visible(field), asked.includes(field) ? el("span", { class: "quiet" }, " – it asked for this") : ""))),
    fields.length > asked.length ? el("p", { class: "quiet" }, "Your approval is for all of these fields.") : "");
}

const requestParts = (request) => [
  el("section", { class: "panel" },
    el("div", { class: "title" }, el("h2", {}, "What will be sent"), request.body?.text ? copyButton(request.body.text) : ""),
    el("pre", {}, request.method, " ", visible(request.url)),
    ...(request.body ? content(request.body) : [])),
  el("details", { class: "panel" }, el("summary", {}, "Headers"),
    el("pre", {}, ...request.headers.flatMap(([name, value]) => [visible(name), ": ", visible(value), "\n"])),
    el("p", { class: "quiet" }, "Gatepane adds the key when it sends the request.")),
];

// Start

async function loadList() {
  const { requests } = await call("/api/requests?state=waiting");
  waiting.clear();
  for (const entry of requests) waiting.set(entry.id, entry);
  drawList();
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
  admin = me.admin;
  document.getElementById("manage").hidden = !admin;
  const logout = document.getElementById("logout");
  if (me.logout_url) { logout.href = me.logout_url; logout.title = `Logged in as ${me.name}`; logout.hidden = false; }
  await load();
  watch();
} catch (error) { fail(error); }

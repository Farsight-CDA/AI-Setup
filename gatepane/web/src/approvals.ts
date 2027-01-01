import { Refused, call, choice, el, fail, icon, logo, main, messageOf, nameOf, send, time, visible } from "./common.js";
import type { Body, Entry, Grant, ListEntry, Me, Request, WantedSecret } from "./types.js";

// What people decided. How the service answered is only for the AI.
const DECIDED: Record<string, string> = { denied: "Denied", expired: "Expired", withdrawn: "Withdrawn by the AI", cancelled: "Cancelled, the rules changed" };

const requested = () => location.pathname.match(/^\/requests\/([a-z0-9]+)$/)?.[1];
const desktop = matchMedia("(min-width: 861px)");
const connection = document.getElementById("connection")!;
const requests = document.getElementById("requests")!;
const review = document.getElementById("review")!;
const waiting = new Map<string, ListEntry>();
let selected: string | undefined = requested();
let shown: Entry | undefined;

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

function from(entry: ListEntry, full = false) {
  const service = nameOf(entry.service_title);
  const initial = logo(service);
  initial.classList.add(`tint-${service.charCodeAt(0) % 3}`);
  const at = el("time", { datetime: entry.created_at }, time(entry.created_at));
  const key = entry.strict ? el("span", { class: "needs" }, icon("key"), full ? "YubiKey required" : "YubiKey") : "";
  return el("div", { class: "source" }, initial, el("span", {}, visible(service)), ...(full ? [at, key] : [key, at]));
}

// All that wait

function ticket(entry: ListEntry) {
  const link = el("a", { class: "ticket", href: `/requests/${entry.id}`, "aria-current": entry.id === selected && "true" },
    from(entry), el("div", { class: "subject" }, visible(entry.summary)));
  link.addEventListener("click", (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    if (requested() !== entry.id) history.pushState(null, "", link.href);
    navigate();
  });
  return link;
}

function drawList() {
  const all = [...waiting.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
  // Only pick a default when nothing is open. An incoming request must never replace a decision under the pointer.
  if (!selected && desktop.matches && all.length) select(all[0].id);
  if (!requested()) document.title = all.length ? `(${all.length}) Gatepane` : "Gatepane";
  document.getElementById("pending")!.textContent = String(all.length);
  const focused = requests.contains(document.activeElement) ? document.activeElement?.getAttribute("href") : null;
  requests.replaceChildren(...all.map(ticket));
  if (focused) requests.querySelector<HTMLAnchorElement>(`a[href="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  main.classList.toggle("empty", !selected && !all.length);
  if (!all.length) requests.append(el("p", { class: "quiet" }, icon("check"), "No pending requests"));
  if (!selected && !all.length) review.replaceChildren(el("div", { class: "nothing" }, icon("shield"), el("h2", {}, "You’re all caught up"),
    el("p", { class: "quiet" }, "New requests will appear here automatically.")));
  if (!selected && all.length) review.replaceChildren();
}

function navigate() {
  const id = requested();
  main.classList.toggle("opened", !!id);
  select(id);
  drawList();
  if (id) {
    if (shown) document.title = `${shown.summary} – Gatepane`;
    review.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }
}

// Active access is independent of the selected request.
const grants = document.getElementById("grants")!;
const count = document.getElementById("count")!;
let grantTimer: number | undefined;
let grantLoad = 0;

function grantRow(grant: Grant) {
  const revoke = el("button", { class: "button plain small" }, "Revoke");
  const cancel = el("button", { class: "button small" }, "Cancel");
  const confirm = el("button", { class: "button small bad" }, "Revoke access");
  const ask = el("div", { class: "confirm", hidden: true },
    el("p", {}, "End access to ", visible(grant.name), " now?"), cancel, confirm);
  revoke.onclick = () => { revoke.hidden = true; ask.hidden = false; cancel.focus(); };
  cancel.onclick = () => { revoke.hidden = false; ask.hidden = true; revoke.focus(); };
  confirm.onclick = async () => {
    confirm.disabled = cancel.disabled = true;
    try {
      await send("DELETE", `/api/grants/${grant.source}/${encodeURIComponent(grant.entry)}`, {});
    } catch (error) {
      if (!(error instanceof Refused) || error.status !== 404) {
        confirm.disabled = cancel.disabled = false;
        ask.querySelector("p")!.textContent = messageOf(error);
        return;
      }
    }
    loadGrants();
  };
  return el("div", { class: "grant" }, el("div", { class: "row" }, icon("lock"),
    el("div", {}, visible(grant.name), el("small", {}, `Until ${time(grant.until)}`)), revoke), ask);
}

async function loadGrants() {
  const load = ++grantLoad;
  clearTimeout(grantTimer);
  try {
    const { grants: all } = await call<{ grants: Grant[] }>("/api/grants");
    if (load !== grantLoad) return;
    count.textContent = String(all.length);
    grants.replaceChildren(...all.map(grantRow));
    if (!all.length) grants.append(el("p", { class: "quiet" }, "No active access"));
    else {
      const end = Math.min(...all.map((grant) => Date.parse(grant.until)));
      grantTimer = window.setTimeout(loadGrants, Math.max(1000, end - Date.now() + 500));
    }
  } catch (error) {
    if (load !== grantLoad) return;
    count.textContent = "–";
    grants.replaceChildren(el("p", { class: "bad", role: "alert" }, messageOf(error)));
  }
}

// One request

const note = el("div");
const bar = el("div", { class: "bar", role: "region", "aria-label": "Decision" });
const fieldList = el("div", { class: "rows fields" });
let detailLoad = 0;

function content(id: string, body: Body) {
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

async function decide(entry: Entry, what: "approve" | "deny") {
  const duration = review.querySelector<HTMLInputElement>("[name=for]:checked");
  const body = what === "approve" && duration ? { for: duration.value } : {};
  const controls = review.querySelectorAll<HTMLInputElement | HTMLButtonElement>(".bar button, [name=for]");
  for (const control of controls) control.disabled = true;
  try {
    const { state } = await send<{ state: string }>("POST", `/api/requests/${entry.id}/${what}`, body, entry.summary);
    waiting.delete(entry.id);
    if (selected === entry.id) {
      ++detailLoad;
      drawEntry({ ...(shown ?? entry), state });
    }
    drawList();
    if (entry.secret) loadGrants();
  } catch (error) {
    if (selected !== entry.id || shown?.state !== "waiting") return;
    for (const control of controls) control.disabled = false;
    if (error instanceof Refused && [404, 409].includes(error.status)) return loadOne(entry.id);
    drawChoice(entry);
    bar.prepend(el("p", { class: "bad grow", role: "alert" }, messageOf(error)));
  }
}

function drawChoice(entry: Entry) {
  bar.replaceChildren(
    el("span", { class: "expiry" }, icon("clock"), `Expires ${time(entry.expires_at)}`),
    el("button", { class: "button deny", onclick: () => decide(entry, "deny") }, icon("close"), "Deny"),
    el("button", { class: entry.strict ? "button key" : "button go", onclick: () => decide(entry, "approve") },
      icon(entry.strict ? "key" : "check"), entry.strict ? "Approve with YubiKey" : "Approve"));
}

function select(id: string | undefined) {
  if (selected === id && shown) return;
  selected = id;
  shown = undefined;
  review.replaceChildren();
  if (!id) return;
  review.append(el("p", { class: "quiet" }, "Loading…"));
  loadOne(id);
}

async function loadOne(id: string) {
  // A later click or live update can finish first.
  const load = ++detailLoad;
  try {
    const entry = await call<Entry>(`/api/requests/${id}`);
    if (load !== detailLoad || selected !== id) return;
    drawEntry(entry);
    if (entry.state !== "waiting" && waiting.delete(id)) drawList();
  } catch (error) {
    if (load !== detailLoad || selected !== id) return;
    shown = undefined;
    const missing = error instanceof Refused && error.status === 404;
    review.replaceChildren(el("div", { class: "nothing" },
      el("h2", {}, missing ? "This request doesn't exist anymore" : "Couldn’t load request"),
      el("p", { class: "quiet", role: "alert" }, missing ? "It was decided earlier, or Gatepane was restarted." : messageOf(error)),
      el("a", { class: "button", href: "/" }, "All requests")));
    if (missing && waiting.delete(id)) drawList();
  }
}

function drawEntry(entry: Entry) {
  const before = shown;
  shown = entry;
  if (requested()) document.title = `${entry.summary} – Gatepane`;
  // Notes and requested fields can change without changing the request or the user's choices.
  note.replaceChildren(...(entry.note ? [el("div", { class: "note" }, el("strong", {}, icon("note"), "AI note"),
    el("p", { class: "text" }, visible(entry.note)))] : []));
  if (entry.secret) {
    const { fields, asked } = entry.secret;
    fieldList.replaceChildren(...fields.map((field) => el("div", { class: "row" }, el("div", {}, visible(field)),
      asked.includes(field) ? el("span", {}, "Requested") : "")));
  }
  if (entry.state === before?.state && entry.strict === before.strict) return;
  const pending = entry.state === "waiting";
  const parts = entry.request ? requestParts(entry.id, entry.request, pending) : secretParts(entry.secret!, pending);
  const description = entry.secret && pending ? "The AI in your devbox will be able to read this secret." : entry.details;
  const detail = el("div", { class: "pad" }, from(entry, true),
    el("h2", {}, visible(entry.summary)), description ? el("p", { class: "description" }, description) : "", note, ...parts);
  if (!pending) {
    const result = DECIDED[entry.state] ?? "Approved";
    review.replaceChildren(el("div", { class: "nothing" }, icon(result === "Approved" ? "check" : "close"),
      el("h2", { role: "status" }, result), el("p", {}, visible(entry.summary)),
      el("a", { class: "button", href: "/" }, "Back to requests")),
      el("details", { class: "archive" }, el("summary", {}, "Request details"), detail));
    return;
  }
  drawChoice(entry);
  review.replaceChildren(detail, bar);
}

const secretParts = ({ fields }: WantedSecret, pending: boolean) => pending ? [
  el("h3", {}, "Fields the AI can read"), fieldList,
  el("p", { class: "hint" }, fields.length > 1
    ? `Approval covers all ${fields.length} fields, including any the AI didn’t request.`
    : "Approval covers this field only."),
  el("h3", {}, "Access duration"), choice("for", "How long the AI may use it", [["hour", "1 hour"], ["day", "1 day"]], "hour", true),
] : [el("h3", {}, "Secret fields"), fieldList];

function requestParts(id: string, request: Request, pending: boolean) {
  const body = el("div", {}, ...(request.body ? content(id, request.body) : []));
  const headers = el("div", { hidden: !!request.body },
    el("pre", {}, ...request.headers.flatMap(([name, value]) => [visible(name), ": ", visible(value), "\n"])),
    el("p", { class: "quiet" }, "Gatepane adds the key when it sends the request."));
  const tabs = choice("payload", "Request data", [["body", "Body"], ["headers", "Headers"]], "body");
  const copy = request.body?.text ? copyButton(request.body.text) : null;
  tabs.onchange = () => {
    body.hidden = !!tabs.querySelector(".headers input:checked");
    headers.hidden = !body.hidden;
    if (copy) copy.hidden = body.hidden;
  };
  return [
    el("div", { class: "payload" }, el("h3", {}, pending ? "What will be sent" : "Request data"), copy ?? "",
      request.body ? tabs : el("span", { class: "quiet" }, "Headers")),
    el("div", { class: "codebox" },
      el("div", { class: "route" }, el("b", {}, request.method), el("code", {}, visible(request.url))), body, headers),
  ];
}

// Start

async function loadList() {
  const { requests } = await call<{ requests: ListEntry[] }>("/api/requests?state=waiting");
  waiting.clear();
  for (const entry of requests) waiting.set(entry.id, entry);
  drawList();
}

function watch() {
  const events = new EventSource("/api/events");
  let ready: Promise<void> | undefined;
  function refresh() {
    connection.textContent = "";
    if (selected) loadOne(selected);
    loadGrants();
    ready = loadList().catch((error) => {
      requests.replaceChildren(el("p", { class: "bad", role: "alert" }, messageOf(error)),
        el("button", { class: "button", onclick: refresh }, "Try again"));
    });
  }
  events.addEventListener("open", refresh);
  events.addEventListener("request", async (event) => {
    // Apply changes after the reconnect snapshot so it cannot overwrite them.
    const snapshot = ready;
    await snapshot;
    if (snapshot !== ready) return;
    const entry: ListEntry = JSON.parse(event.data);
    const before = waiting.get(entry.id);
    if (entry.id === selected) {
      if (shown && shown.state !== "waiting") return;
      if (!shown || (shown.secret && entry.state === "waiting")) loadOne(entry.id);
      else {
        ++detailLoad;
        drawEntry({ ...shown, ...entry });
      }
    }
    if (entry.state === "waiting") waiting.set(entry.id, entry); else waiting.delete(entry.id);
    if (entry.state === "granted") loadGrants();
    // On connection the stream repeats every waiting request, including ones already in the snapshot.
    if (before && entry.state === "waiting" && entry.strict === before.strict) return;
    drawList();
  });
  function disconnected() {
    if (!ready) refresh();
    connection.textContent = "Not connected, trying again…";
  }
  events.addEventListener("error", disconnected);
  // Still show requests if a proxy stalls the event stream.
  setTimeout(() => { if (!ready) disconnected(); }, 1500);
}

try {
  const me = await call<Me>("/api/me");
  const account = document.getElementById("account")!;
  account.append(logo(me.title), el("span", {}, me.title));
  account.setAttribute("aria-label", `Account: ${me.title}`);
  account.hidden = false;
  main.classList.toggle("opened", !!selected);
  window.addEventListener("popstate", navigate);
  desktop.addEventListener("change", navigate);
  document.getElementById("access")!.addEventListener("toggle", (event) => {
    if ((event.target as HTMLDetailsElement).open) loadGrants();
  });
  watch();
} catch (error) { fail(error); }

import { call, choice, el, fail, icon, keyRows, logo, main, send, time, visible } from "/common.js";

const CHOICES = [["allow", "Allow"], ["approval", "Tap"], ["yubikey", "YubiKey"], ["deny", "Block"]];
const API = "/api/manage";
const id = location.pathname.match(/^\/manage\/services\/([a-z0-9-]+)$/)?.[1];

const heading = (title, text, ...more) => el("div", { class: "head" }, el("div", {}, el("h1", {}, title), el("p", { class: "quiet" }, text)), ...more);
const back = () => el("a", { class: "quiet small", href: "/manage" }, "← Services");

const rule = (name, text, small, then, problem) => el("div", { class: "row" },
  el("div", {}, visible(text), el("small", { class: problem ? "bad" : "quiet" }, visible(problem || small))), choice(name, text, CHOICES, then));

// A form whose bar only shows up once something changed.
function settings(what, save, ...parts) {
  const status = el("p", { class: "grow bad", role: "alert" });
  const button = el("button", { class: "button key" }, icon("key"), "Save with YubiKey");
  const bar = el("div", { class: "bar", hidden: true }, status, el("button", { type: "button", class: "button plain", onclick: () => load() }, "Discard"), button);
  const form = el("form", {
    class: "wide",
    oninput: () => { bar.hidden = false; },
    onsubmit: async (event) => {
      event.preventDefault();
      button.disabled = true;
      status.textContent = "";
      try { await save(new FormData(form)); await load(); } catch (error) { status.textContent = error.message; button.disabled = false; }
    },
  }, ...parts, bar);
  form.style.padding = "0";
  return form;
}

// All services

async function loadServices() {
  const [{ services }, { packages }] = await Promise.all([call(`${API}/services`), call(`${API}/setup`)]);
  document.title = "Services – Gatepane";
  const count = (service, ...then) => service.actions.filter((a) => then.includes(a.then)).length;
  main.replaceChildren(
    heading("Services", "What the AI can reach through Gatepane, in every devbox.", packages.length > services.length ? el("a", { class: "button go", href: "/manage/services/new" }, "Add service") : ""),
    ...services.map((s) => el("a", { class: "card", href: `/manage/services/${s.id}` }, el("div", { class: "head" }, logo(s.title, true),
      el("div", {}, el("b", {}, s.title), el("p", { class: "quiet small" }, s.description)),
      s.key_found ? el("span", { class: "quiet small" }, `${count(s, "allow")} allowed, ${count(s, "approval", "yubikey")} ask, ${count(s, "deny")} blocked`) : el("span", { class: "bad small" }, "Key missing")))));
  if (!services.length) main.append(el("p", { class: "quiet" }, "There are none yet. Add one, and the AI can use it."));
}

// One service

const rules = (actions) => [["View", true], ["Create, change and delete", false]].map(([title, reads]) => [title, actions.filter((a) => a.reads === reads)])
  .filter(([, some]) => some.length)
  .flatMap(([title, some]) => [el("p", { class: "group" }, title), el("div", { class: "rows" }, ...some.map((a) => rule(`action:${a.name}`, a.text, a.details, a.then)))]);

function removeRow(service) {
  const problem = el("small", { class: "bad", role: "alert" });
  const remove = el("button", { type: "button", class: "button small bad", onclick: async () => {
    remove.disabled = true;
    try { await send("DELETE", `${API}/services/${service.id}`, {}, `Remove ${service.title}`); location.href = "/manage"; } catch (error) { problem.textContent = error.message; remove.disabled = false; }
  } }, "Remove");
  return el("div", { class: "row" }, el("div", {}, `Remove ${service.title}`, el("small", {}, "The AI can't use it anymore, and waiting requests end."), problem), remove);
}

async function loadService() {
  const [setup, service, { services }] = await Promise.all([call(`${API}/setup`), id === "new" ? null : call(`${API}/services/${id}`), call(`${API}/services`)]);
  const packages = setup.packages.filter((p) => !services.some((s) => s.package === p.name));
  if (!service && !packages.length) { location.href = "/manage"; return; }
  const title = service?.title ?? "Add a service";
  document.title = `${title} – Gatepane`;

  const list = el("div", { class: "wide" }, ...rules((service ?? packages[0]).actions));
  list.style.padding = "0";
  const kind = el("select", { "aria-label": "Service", onchange: () => list.replaceChildren(...rules(packages.find((p) => p.name === kind.value).actions)) }, ...packages.map((p) => el("option", { value: p.name }, p.title)));
  const option = (key, text = key) => el("option", { value: key, selected: key === service?.key }, text);
  const missing = service && !service.key_found;
  const key = el("select", { name: "key", required: true, "aria-label": "Key" }, ...(service ? [] : [option("", "Choose a key")]), ...(missing ? [option(service.key)] : []), ...setup.keys.map((name) => option(name)));

  main.replaceChildren(settings(title, async (data) => {
    const actions = {};
    for (const [name, value] of data) if (name.startsWith("action:")) actions[name.slice(7)] = value;
    const body = { package: service?.package ?? kind.value, key: data.get("key"), actions };
    await send(service ? "PUT" : "POST", service ? `${API}/services/${id}` : `${API}/services`, body, service ? `Change ${title}` : "Add a service");
    if (!service) location.href = "/manage";
  },
  back(),
  service ? el("div", { class: "head" }, logo(title, true), el("div", {}, el("h1", {}, title), el("p", { class: "quiet" }, "Applies to every devbox"))) : heading(title, "Nothing is allowed until you choose it.", kind),
  list,
  el("p", { class: "group" }, "Settings"),
  el("div", { class: "rows" },
    el("div", { class: "row" }, el("div", {}, "Key", el("small", { class: missing ? "bad" : "quiet" }, missing ? "This key isn't in Gatepane's configuration." : "Gatepane adds it, and the AI never gets it.")), key),
    service ? removeRow(service) : "")));
}

// Secrets

async function loadSecrets() {
  const { secrets, problems } = await call(`${API}/secrets`);
  document.title = "Secrets – Gatepane";
  main.replaceChildren(settings("Secrets", (data) => {
    const changed = secrets.filter((s, i) => data.get(`secret:${i}`) !== s.then).map((s) => ({ source: s.source, entry: s.entry, name: s.name, then: data.get(`secret:${secrets.indexOf(s)}`) }));
    return changed.length ? send("PUT", `${API}/secrets`, { secrets: changed }, `Change ${changed.length === 1 ? changed[0].name : `${changed.length} secrets`}`) : null;
  },
  heading("Secrets", "What the AI can read itself, in every devbox. With Tap and YubiKey, whoever approves chooses for how long."),
  ...problems.map((problem) => el("p", { class: "bad" }, problem)),
  secrets.length ? el("div", { class: "rows" }, ...secrets.map((s, i) => rule(`secret:${i}`, s.name, s.fields.join(", "), s.then, s.problem)))
    : el("p", { class: "quiet" }, "There are none. Where they come from is set in Gatepane's configuration.")));
}

// People

async function loadPeople(link) {
  const { people } = await call(`${API}/people`);
  document.title = "People – Gatepane";
  const management = people.find((p) => p.id === "management");
  const row = (p) => {
    const problem = el("small", { class: "bad", role: "alert" });
    const own = p === management;
    const button = el("button", { class: p.keys ? "button small" : "button go small", onclick: async () => {
      button.disabled = true;
      problem.textContent = "";
      try { await loadPeople({ id: p.id, ...await send("POST", `${API}/people/${p.id}/link`, {}, p.keys && !own ? `Reset ${p.title}` : `Create a link for ${p.title}`) }); } catch (error) { problem.textContent = error.message; button.disabled = false; }
    } }, p.keys && !own ? "Reset" : "Create link");
    const state = own ? "Somebody else who should change these settings" : p.keys ? `devbox ${p.id}, ${p.keys === 1 ? "1 key" : `${p.keys} keys`}` : `devbox ${p.id}, no key yet`;
    if (link?.id !== p.id) {
      return el("div", { class: "row" }, el("div", {}, own ? "Invite" : visible(p.title), el("small", { class: p.keys ? "quiet" : "warn" }, state, p.link_until ? `, link until ${time(p.link_until)}` : ""), problem), button);
    }
    const copy = el("button", { class: "button go small", onclick: async () => { try { await navigator.clipboard.writeText(link.url); copy.textContent = "Copied"; } catch { copy.textContent = "Can't copy"; } } }, "Copy");
    return el("div", { class: "row" }, el("div", {}, own ? "Invite" : visible(p.title), el("small", { class: "warn" }, `Works once, until ${time(link.until)}`), el("pre", {}, link.url),
      el("small", {}, own ? "Whoever uses it first can change everything here." : `Send it to ${p.title} directly. Whoever uses it first can approve in this devbox.`)), copy);
  };
  main.replaceChildren(
    heading("People", "Everyone with a devbox. They only see and approve requests from their own."),
    el("div", { class: "rows" }, ...people.filter((p) => p !== management).map(row)),
    el("p", { class: "quiet small" }, "Reset removes somebody's keys and logs them out, for example after they lost their YubiKey."),
    el("h2", {}, "Management"), el("p", { class: "quiet" }, "These keys can change everything here, but approve nothing."),
    ...await keyRows(API, () => loadPeople()), el("div", { class: "rows" }, row(management)));
}

const page = { "/manage/secrets": loadSecrets, "/manage/people": loadPeople }[location.pathname] ?? (id ? loadService : loadServices);
const current = page === loadSecrets || page === loadPeople ? location.pathname : "/manage";
document.querySelector(`.side a[href="${current}"]`).setAttribute("aria-current", "page");
document.getElementById("logout").addEventListener("click", () => send("POST", `${API}/logout`, {}).then(() => { location.href = "/login"; }, fail));
const load = () => page();
load().catch(fail);

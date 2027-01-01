import { call, choice, el, fail, keyRows, logo, main, messageOf, send, time, visible } from "./common.js";
import type { Action, NewLink, Person, Secret, Service, Setup, Then } from "./types.js";

const CHOICES: [Then, string][] = [["allow", "Allow"], ["approval", "Tap"], ["yubikey", "YubiKey"], ["deny", "Block"]];
const API = "/api/manage";
const id = location.pathname.match(/^\/manage\/services\/([a-z0-9-]+)$/)?.[1];

const heading = (title: string, text: string, ...more: (Node | string)[]) => el("div", { class: "head" }, el("div", {}, el("h1", {}, title), el("p", { class: "quiet" }, text)), ...more);
const back = () => el("a", { class: "quiet small", href: "/manage" }, "← Services");

const rule = (name: string, text: string, small: string, then: Then, problem = "") => el("div", { class: "row" },
  el("div", {}, visible(text), el("small", { class: problem ? "bad" : "quiet" }, visible(problem || small))), choice(name, text, CHOICES, then));

// A form whose bar only shows up once something changed.
function settings(save: (data: FormData) => Promise<unknown>, ...parts: (Node | string)[]) {
  const status = el("p", { class: "grow bad", role: "alert" });
  const button = el("button", { class: "button go" }, "Save");
  const bar = el("div", { class: "bar", hidden: true }, status, el("button", { type: "button", class: "button plain", onclick: () => load() }, "Discard"), button);
  const form: HTMLFormElement = el("form", {
    class: "wide",
    oninput: () => { bar.hidden = false; },
    onsubmit: async (event) => {
      event.preventDefault();
      button.disabled = true;
      status.textContent = "";
      try { await save(new FormData(form)); await load(); } catch (error) { status.textContent = messageOf(error); button.disabled = false; }
    },
  }, ...parts, bar);
  form.style.padding = "0";
  return form;
}

// All services

async function loadServices() {
  const [{ services }, { packages }] = await Promise.all([call<{ services: Service[] }>(`${API}/services`), call<Setup>(`${API}/setup`)]);
  document.title = "Services – Gatepane";
  const count = (service: Service, ...then: Then[]) => service.actions.filter((a) => then.includes(a.then)).length;
  main.replaceChildren(
    heading("Services", "What the AI can reach through Gatepane, in every devbox.", packages.length > services.length ? el("a", { class: "button go", href: "/manage/services/new" }, "Add service") : ""),
    ...services.map((s) => el("a", { class: "card", href: `/manage/services/${s.id}` }, el("div", { class: "head" }, logo(s.title, true),
      el("div", {}, el("b", {}, s.title), el("p", { class: "quiet small" }, s.description)),
      s.key_found ? el("span", { class: "quiet small" }, `${count(s, "allow")} allowed, ${count(s, "approval", "yubikey")} ask, ${count(s, "deny")} blocked`) : el("span", { class: "bad small" }, "Key missing")))));
  if (!services.length) main.append(el("p", { class: "quiet" }, "There are none yet. Add one, and the AI can use it."));
}

// One service

const rules = (actions: Action[]) => [{ title: "View", reads: true }, { title: "Create, change and delete", reads: false }]
  .map(({ title, reads }) => ({ title, some: actions.filter((a) => a.reads === reads) }))
  .filter(({ some }) => some.length)
  .flatMap(({ title, some }) => [el("p", { class: "group" }, title), el("div", { class: "rows" }, ...some.map((a) => rule(`action:${a.name}`, a.text, a.details, a.then)))]);

function removeRow(service: Service) {
  const problem = el("small", { class: "bad", role: "alert" });
  const remove: HTMLButtonElement = el("button", { type: "button", class: "button small bad", onclick: async () => {
    remove.disabled = true;
    try { await send("DELETE", `${API}/services/${service.id}`, {}); location.href = "/manage"; } catch (error) { problem.textContent = messageOf(error); remove.disabled = false; }
  } }, "Remove");
  return el("div", { class: "row" }, el("div", {}, `Remove ${service.title}`, el("small", {}, "The AI can't use it anymore, and waiting requests end."), problem), remove);
}

async function loadService() {
  const [setup, service, { services }] = await Promise.all([call<Setup>(`${API}/setup`), id === "new" ? null : call<Service>(`${API}/services/${id}`), call<{ services: Service[] }>(`${API}/services`)]);
  const packages = setup.packages.filter((p) => !services.some((s) => s.package === p.name));
  if (!service && !packages.length) { location.href = "/manage"; return; }
  const title = service?.title ?? "Add a service";
  document.title = `${title} – Gatepane`;

  const list = el("div", { class: "wide" }, ...rules((service ?? packages[0]).actions));
  list.style.padding = "0";
  const kind: HTMLSelectElement = el("select", { "aria-label": "Service", onchange: () => list.replaceChildren(...rules(packages.find((p) => p.name === kind.value)!.actions)) }, ...packages.map((p) => el("option", { value: p.name }, p.title)));
  const option = (key: string, text = key) => el("option", { value: key, selected: key === service?.key }, text);
  const missing = service && !service.key_found;
  const key = el("select", { name: "key", required: true, "aria-label": "Key" }, ...(service ? [] : [option("", "Choose a key")]), ...(missing ? [option(service.key)] : []), ...setup.keys.map((name) => option(name)));

  main.replaceChildren(settings(async (data) => {
    const actions: Record<string, FormDataEntryValue> = {};
    for (const [name, value] of data) if (name.startsWith("action:")) actions[name.slice(7)] = value;
    const body = { package: service?.package ?? kind.value, key: data.get("key"), actions };
    await send(service ? "PUT" : "POST", service ? `${API}/services/${id}` : `${API}/services`, body);
    if (!service) location.href = "/manage";
  },
  back(),
  service ? el("div", { class: "head" }, logo(title, true), el("div", {}, el("h1", {}, title), el("p", { class: "quiet" }, "Applies to every devbox. Saving cancels its waiting requests, and the AI has to ask again."))) : heading(title, "Nothing is allowed until you choose it.", kind),
  list,
  el("p", { class: "group" }, "Settings"),
  el("div", { class: "rows" },
    el("div", { class: "row" }, el("div", {}, "Key", el("small", { class: missing ? "bad" : "quiet" }, missing ? "This key isn't in Gatepane's configuration." : "Gatepane adds it, and the AI never gets it.")), key),
    service ? removeRow(service) : "")));
}

// Secrets

async function loadSecrets() {
  const { secrets, problems } = await call<{ secrets: Secret[]; problems: string[] }>(`${API}/secrets`);
  document.title = "Secrets – Gatepane";
  main.replaceChildren(settings(async (data) => {
    const changed = secrets.filter((s, i) => data.get(`secret:${i}`) !== s.then).map((s) => ({ source: s.source, entry: s.entry, name: s.name, then: data.get(`secret:${secrets.indexOf(s)}`) }));
    return changed.length ? send("PUT", `${API}/secrets`, { secrets: changed }) : null;
  },
  heading("Secrets", "What the AI can read itself, in every devbox. With Tap and YubiKey, whoever approves chooses for how long. Changing a secret cancels its waiting requests, and blocking it also ends access that was approved."),
  ...problems.map((problem) => el("p", { class: "bad" }, problem)),
  secrets.length ? el("div", { class: "rows" }, ...secrets.map((s, i) => rule(`secret:${i}`, s.name, s.fields.join(", "), s.then, s.problem)))
    : el("p", { class: "quiet" }, "There are none. Where they come from is set in Gatepane's configuration.")));
}

// People

async function loadPeople(link?: NewLink & { id: string }) {
  const { people } = await call<{ people: Person[] }>(`${API}/people`);
  document.title = "People – Gatepane";
  const management = people.find((p) => p.id === "management")!;
  const row = (p: Person) => {
    const problem = el("small", { class: "bad", role: "alert" });
    const own = p === management;
    const button: HTMLButtonElement = el("button", { class: p.keys ? "button small" : "button go small", onclick: async () => {
      button.disabled = true;
      problem.textContent = "";
      try { await loadPeople({ id: p.id, ...await send<NewLink>("POST", `${API}/people/${p.id}/link`, {}) }); } catch (error) { problem.textContent = messageOf(error); button.disabled = false; }
    } }, p.keys && !own ? "Reset" : "Create link");
    const state = own ? "Somebody else who should change these settings" : p.keys ? `devbox ${p.id}, ${p.keys === 1 ? "1 key" : `${p.keys} keys`}` : `devbox ${p.id}, no key yet`;
    if (link?.id !== p.id) {
      return el("div", { class: "row" }, el("div", {}, own ? "Invite" : visible(p.title), el("small", { class: p.keys ? "quiet" : "warn" }, state, p.link_until ? `, link until ${time(p.link_until)}` : ""), problem), button);
    }
    const copy: HTMLButtonElement = el("button", { class: "button go small", onclick: async () => { try { await navigator.clipboard.writeText(link.url); copy.textContent = "Copied"; } catch { copy.textContent = "Can't copy"; } } }, "Copy");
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
document.querySelector(`.side a[href="${current}"]`)!.setAttribute("aria-current", "page");
document.getElementById("logout")!.addEventListener("click", () => send("POST", `${API}/logout`, {}).then(() => { location.href = "/login"; }, fail));
const load = () => page();
load().catch(fail);

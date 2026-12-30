import { call, choice, el, fail, logo, main, nameOf, send, time, visible } from "/common.js";

const CHOICES = [["allow", "Allow"], ["approval", "Ask first"], ["deny", "Block"]];
const id = location.pathname.match(/^\/manage\/services\/([a-z0-9-]+)$/)?.[1];

// All services

async function loadServices() {
  const [{ services }, { packages }] = await Promise.all([call("/api/services"), call("/api/setup")]);
  document.title = "Services – Gatepane";
  const count = (service, then) => service.actions.filter((a) => a.then === then).length;
  main.replaceChildren(
    el("div", { class: "head" }, el("div", {}, el("h1", {}, "Services"), el("p", { class: "quiet" }, "What the AI can reach through Gatepane.")),
      packages.length > services.length ? el("a", { class: "button go", href: "/manage/services/new" }, "Add service") : ""),
    ...services.map((s) => el("a", { class: "panel service", href: `/manage/services/${s.id}` }, logo(s.title),
      el("div", {}, el("h2", {}, s.title), el("p", { class: "quiet" }, s.description)),
      el("div", {}, el("p", {}, `${count(s, "allow")} allowed`), el("p", { class: "quiet" }, `${count(s, "approval")} ask first`)),
      el("div", {}, el("p", { class: s.key_found ? "good" : "bad" }, s.key_found ? "Key found" : "Key missing"), el("p", { class: "quiet" }, s.key)))));
  if (!services.length) main.append(el("p", { class: "quiet" }, "There are none yet. Add one, and the AI can use it."));
}

// One service

function rule(action) {
  return el("div", { class: "rule" },
    el("div", {}, el("p", {}, action.text), el("p", { class: "quiet" }, action.details)),
    choice(`action:${action.name}`, action.text, CHOICES, action.then));
}

function rules(actions) {
  return [["View", true], ["Create, change and delete", false]].map(([title, reads]) => [title, actions.filter((a) => a.reads === reads)])
    .filter(([, some]) => some.length).map(([title, some]) => el("section", { class: "panel rules" }, el("h2", {}, title), ...some.map(rule)));
}

function keyPanel(keys, service) {
  const missing = service && !service.key_found;
  const option = (key, text = key) => el("option", { value: key, selected: key === service?.key }, text);
  return el("section", { class: "panel" }, el("h2", {}, "Key"),
    el("select", { name: "key", required: true, "aria-label": "Key" }, ...(service ? [] : [option("", "Choose a key")]), ...(missing ? [option(service.key)] : []), ...keys.map((key) => option(key))),
    missing ? el("p", { class: "bad" }, "This key isn't in Gatepane's configuration.") : "");
}

function removePanel(service) {
  const problem = el("p", { class: "bad", role: "status" });
  const ask = el("button", { type: "button", class: "small bad", onclick: () => ask.replaceWith(sure) }, "Remove…");
  const sure = el("button", { type: "button", class: "small bad", onclick: async () => {
    try { await send("DELETE", `/api/services/${service.id}`, {}); location.href = "/manage"; } catch (error) { problem.textContent = error.message; }
  } }, `Yes, remove ${service.title}`);
  return el("section", { class: "panel" }, el("h2", {}, "Remove service"),
    el("p", { class: "quiet" }, "The AI can't use it anymore, and waiting requests end. The key stays where it is."), ask, problem);
}

async function loadService(saved) {
  const [setup, service, { services }] = await Promise.all([call("/api/setup"), id === "new" ? null : call(`/api/services/${id}`), call("/api/services")]);
  const packages = setup.packages.filter((p) => !services.some((s) => s.package === p.name));
  if (!service && !packages.length) { location.href = "/manage"; return; }
  const title = service?.title ?? "Add a service";
  document.title = `${title} – Gatepane`;

  const list = el("div", { class: "stack" }, ...rules((service ?? packages[0]).actions));
  const choice = el("select", { "aria-label": "Service", onchange: () => list.replaceChildren(...rules(packages.find((p) => p.name === choice.value).actions)) },
    ...packages.map((p) => el("option", { value: p.name }, p.title)));

  const status = el("p", { class: "grow quiet", role: "status" }, service ? "Unsaved changes" : "Nothing is allowed until you choose it.");
  const save = el("button", { class: "go" }, service ? "Save" : "Add");
  const bar = el("div", { class: "bar", hidden: !!service }, el("div", {}, status,
    service ? el("button", { type: "button", onclick: () => load() }, "Discard") : el("a", { class: "button", href: "/manage" }, "Cancel"), save));

  const note = el("p", { class: "good", role: "status" }, saved ? "Saved" : "");
  const form = el("form", {
    oninput: () => { bar.hidden = false; note.textContent = ""; },
    onsubmit: async (event) => {
      event.preventDefault();
      const data = new FormData(form);
      const actions = {};
      for (const [name, value] of data) if (name.startsWith("action:")) actions[name.slice(7)] = value;
      save.disabled = true;
      try {
        await send(service ? "PUT" : "POST", service ? `/api/services/${id}` : "/api/services", { package: service?.package ?? choice.value, key: data.get("key"), actions });
        if (service) await loadService(true); else location.href = "/manage";
      } catch (error) { status.className = "grow bad"; status.textContent = error.message; }
      save.disabled = false;
    },
  },
  el("div", { class: "head" }, service ? logo(title) : "",
    el("div", {}, el("p", {}, el("a", { class: "quiet", href: "/manage" }, "← Services")), el("h1", {}, title)), note),
  el("div", { class: "two" }, list,
    el("aside", { class: "stack" }, service ? "" : el("section", { class: "panel" }, el("h2", {}, "Service"), choice),
      keyPanel(setup.keys, service), service ? removePanel(service) : "")),
  bar);
  main.replaceChildren(form);
}

// Secrets

async function loadSecrets() {
  const { secrets, problems } = await call("/api/secrets");
  document.title = "Secrets – Gatepane";
  const row = (s) => {
    const revoke = el("button", { class: "small bad", onclick: async () => {
      revoke.disabled = true;
      try { await send("DELETE", `/api/secrets/${s.source}/${encodeURIComponent(s.entry)}`, {}); } catch (error) { if (error.status !== 404) return fail(error); }
      loadSecrets().catch(fail);
    } }, "Revoke");
    return el("div", { class: "rule" },
      el("div", {}, el("p", {}, visible(s.name)), el("p", { class: s.problem ? "bad" : "quiet" }, visible(s.problem || s.fields.join(", ")))),
      ...(s.allowed ? [el("p", {}, s.until ? `Until ${time(s.until)}` : "Always"), revoke] : []));
  };
  const group = (title, some) => (some.length ? [el("section", { class: "panel rules" }, el("h2", {}, title), ...some.map(row))] : []);
  main.replaceChildren(
    el("div", { class: "head" }, el("div", {}, el("h1", {}, "Secrets"), el("p", { class: "quiet" }, "The AI asks for each one when it needs it. When you approve it, you choose for how long."))),
    ...problems.map((problem) => el("p", { class: "bad" }, problem)),
    el("div", { class: "stack" }, ...group("The AI can use", secrets.filter((s) => s.allowed)), ...group("Needs your approval", secrets.filter((s) => !s.allowed))));
  if (!secrets.length && !problems.length) main.append(el("p", { class: "quiet" }, "There are none. Where they come from is set in Gatepane's configuration."));
}

const showSecrets = location.pathname === "/manage/secrets";
document.querySelector(`.side a[href="${showSecrets ? "/manage/secrets" : "/manage"}"]`).setAttribute("aria-current", "page");
const load = () => (showSecrets ? loadSecrets() : id ? loadService() : loadServices()).catch(fail);
load();

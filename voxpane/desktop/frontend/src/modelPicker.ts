import type { Model } from "./ipc"

export function span(className: string, text = "") {
  const node = document.createElement("span")
  node.className = className
  node.textContent = text
  return node
}

const strength = new Map(Object.entries({ minimal: 1, low: 1, medium: 2, high: 3, xhigh: 4, max: 4 }))

export function effort(value: string) {
  const label = value === "xhigh" ? "Extra high" : value ? value[0].toUpperCase() + value.slice(1) : "Default"
  const level = span("effort")
  const count = strength.get(value)
  const icon = span(count ? "bars" : "automatic")
  if (count) {
    for (let i = 0; i < 4; i++) {
      const bar = document.createElement("i")
      bar.style.height = `${4 + 3 * i}px`
      if (i >= count) bar.style.opacity = "0.23"
      icon.append(bar)
    }
  }
  level.title = label
  level.append(icon, span("levelName", label))
  return level
}

function column(title: string) {
  const group = document.createElement("div")
  group.setAttribute("role", "radiogroup")
  group.setAttribute("aria-label", title)
  group.append(span("columnTitle", title))
  return group
}

export function modelSummary(summary: HTMLElement, catalog: Model[], selection: string) {
  const [id, variant = ""] = selection.split("#")
  const current = catalog.find(m => m.id === id)
  summary.replaceChildren(span("modelName", current?.name || id || "Choose model"))
  summary.dataset.provider = id.split("/")[0]
  if (id && (!current || (variant && !current.variants.includes(variant)))) summary.append(span("missing", "(unavailable)"))
  else if (current?.variants.length) summary.append(effort(variant))
}

export type ModelChanges = { model?: string; listener?: string }

type PickerOptions = {
  primaryLabel?: string
  // Android supplies its own navigation and applies each tap immediately.
  header?: { title: HTMLElement; back: HTMLButtonElement; subtitle?: (listening: boolean) => string }
  onClose?: () => void
}

export function modelPicker(root: HTMLElement, apply: (changes: ModelChanges) => void,
  { header, primaryLabel = "Model", onClose }: PickerOptions) {
  const models = column("Model")
  const levels = column("Reasoning")
  const empty = span("emptyModels", "No matching models")
  let query = ""
  function filter(text: string) {
    query = text
    const terms = text.toLowerCase().trim().split(/\s+/)
    let matches = 0
    for (const row of models.querySelectorAll("label")) {
      const key = `${row.title} ${row.textContent} ${row.dataset.provider || ""}`.toLowerCase()
      row.hidden = !terms.every(term => key.includes(term))
      if (!row.hidden) matches++
    }
    empty.hidden = matches > 0
    for (const section of models.querySelectorAll<HTMLElement>(".modelGroup")) {
      section.hidden = !section.querySelector("label:not([hidden])")
    }
    models.scrollTop = 0
    reveal()
  }
  const cards = document.createElement("div")
  cards.className = "modelCards"
  const detail = document.createElement("div")
  detail.className = "modelPicker"
  const toolbar = document.createElement("div")
  toolbar.className = "modelTools"
  const search = document.createElement("input")
  search.type = "search"
  search.autocomplete = "off"
  search.id = root.id.replace("Picker", "Search")
  search.placeholder = "Search models"
  search.setAttribute("aria-label", search.placeholder)
  search.oninput = () => filter(search.value)
  const note = span("listeningNote", "For all conversations on this connection")
  toolbar.append(search)
  detail.append(models, levels)
  function card(label: string, audio: boolean) {
    const button = document.createElement("button")
    button.type = "button"
    button.className = "modelCard model-summary"
    button.onclick = () => navigate(audio)
    const text = span("cardText")
    const name = span("modelName")
    text.append(span("cardRole", label), name)
    const level = span("cardLevel")
    button.append(text, level, span("cardArrow", "›"))
    cards.append(button)
    return { button, update(value: string) {
      const [id, variant = ""] = value.split("#")
      const model = catalog.find(m => m.id === id && (!audio || m.audio))
      button.dataset.provider = id.split("/")[0]
      const missing = id && (!model || (variant && !model.variants.includes(variant)))
      name.textContent = (model?.name || id || "Choose model") + (missing ? " (unavailable)" : "")
      level.replaceChildren()
      if (!missing && model?.variants.length) level.append(effort(variant))
    } }
  }
  const primaryCard = card(primaryLabel, false)
  const audioCard = card("Listening model", true)
  audioCard.button.title = "Applies to all conversations on this connection"
  const primaryLevels = new Map<string, string>()
  const listeningLevels = new Map<string, string>()
  // Switching models during an edit should also remember their reasoning levels.
  const draftLevels = new Map<string, string>()
  root.classList.add("modelBrowser")
  root.append(cards, toolbar, note, detail)
  let draft: ModelChanges = {}
  const actions = document.createElement("div")
  const done = document.createElement("button")
  if (!header) {
    actions.className = "modelActions"
    const cancel = document.createElement("button")
    cancel.textContent = "Cancel"
    cancel.className = "quiet"
    cancel.onclick = () => back()
    done.textContent = "Done"
    done.className = "primary"
    done.onclick = () => {
      const changes: ModelChanges = {}
      if (draft.model && draft.model !== main) changes.model = draft.model
      // Going back to native audio must not commit a hidden connection-wide change.
      if (!audioCard.button.hidden && draft.listener && draft.listener !== listener) changes.listener = draft.listener
      main = changes.model ?? main
      listener = changes.listener ?? listener
      back()
      if (changes.model || changes.listener) apply(changes)
    }
    actions.append(cancel, done)
    root.append(actions)
  }
  let connection = "", last = ""
  let listening = false, open = false
  let opener = primaryCard
  let catalog: Model[] = [], main = "", listener = ""

  function navigate(next: boolean, backLabel = "Back to model cards") {
    if (open && next === listening) {
      search.focus({ preventScroll: true })
      return
    }
    if (!open) opener = next ? audioCard : primaryCard
    open = true
    listening = next
    search.value = query = ""
    render(catalog, main, listener, connection)
    reveal()
    if (header && !header.subtitle) header.back.setAttribute("aria-label", backLabel)
    ;(header?.back ?? search).focus({ preventScroll: true })
  }
  function back() {
    if (!open) return false
    draft = {}
    draftLevels.clear()
    open = listening = false
    search.value = query = ""
    render(catalog, main, listener, connection)
    if (onClose) onClose()
    else (opener.button.hidden ? primaryCard : opener).button.focus({ preventScroll: true })
    return true
  }

  function option(group: HTMLElement, value: string, checked: boolean, content: HTMLElement, unavailable = false) {
    const row = document.createElement("label")
    const radio = document.createElement("input")
    radio.type = "radio"
    radio.name = root.id + (group === levels ? "Effort" : "Model")
    radio.value = value
    radio.disabled = unavailable
    radio.checked = checked
    row.title = value || "Model default"
    row.append(radio, content)
    group.append(row)
    return radio
  }

  function render(all: Model[], primary: string, audio: string, scope = "") {
    if (scope !== connection) {
      if (open) onClose?.()
      connection = scope
      primaryLevels.clear()
      listeningLevels.clear()
      draftLevels.clear()
      draft = {}
      open = listening = false
      search.value = query = ""
    }
    const answer = draft.model ?? primary
    const answerId = answer.split("#")[0]
    const external = all.find(m => m.id === answerId)?.audio === false
    if (!external && listening) {
      listening = false
      if (header) open = false
      search.value = query = ""
    }
    const microphone = draft.listener ?? audio
    const key = JSON.stringify([all, primary, audio, scope, listening, open, draft])
    if (key === last) return
    last = key
    catalog = all
    main = primary
    listener = audio
    const list = listening ? all.filter(m => m.audio) : all
    const selection = listening ? microphone : answer
    cards.hidden = !!header && open
    root.classList.toggle("editing", open)
    toolbar.hidden = detail.hidden = actions.hidden = !open
    note.hidden = !!header || !listening
    primaryCard.update(answer)
    audioCard.button.hidden = !external
    audioCard.update(microphone)
    if (!header) {
      for (const card of [primaryCard, audioCard]) {
        if (open) card.button.setAttribute("aria-pressed", String(listening === (card === audioCard)))
        else card.button.removeAttribute("aria-pressed")
      }
    }
    const title = listening ? "Listening model" : "Model"
    if (header) {
      header.title.textContent = open ? title : ""
      const subtitle = header.subtitle?.(listening) ?? (listening ? "For all conversations on this connection" : "")
      if (open && subtitle) header.title.append(span("cardRole", subtitle))
      if (!header.subtitle && !open) header.back.setAttribute("aria-label", "Back to conversations")
    }
    // Only confirmed choices affect the level offered on a later visit.
    for (const [value, memory] of [[main, primaryLevels], [listener, listeningLevels]] as const) {
      const [id, level = ""] = value.split("#")
      if (id) memory.set(id, level)
    }
    if (!open) return
    const available = (value: string, audioOnly = false) => {
      const [id, variant] = value.split("#")
      return all.some(m => m.id === id && (!audioOnly || m.audio) && (!variant || m.variants.includes(variant)))
    }
    done.disabled = !available(answer) || (external && !available(microphone, true))
    const remembered = listening ? listeningLevels : primaryLevels
    const [id, variant = ""] = selection.split("#")
    const current = list.find(m => m.id === id)
    const variants = current?.variants ?? []
    const missing = !current || (!!variant && !variants.includes(variant))
    const focused = document.activeElement?.closest('[role="radiogroup"]')
    for (const group of [models, levels]) group.replaceChildren(group.firstChild!)
    const choose = (model: Model, value: string) => {
      const next = model.id + (value ? "#" + value : "")
      const changes = listening ? { listener: next } : { model: next }
      if (!header) {
        draftLevels.set(`${listening}:${model.id}`, value)
        Object.assign(draft, changes)
        render(all, main, listener, scope)
      } else {
        render(all, changes.model ?? main, changes.listener ?? listener, scope)
        apply(changes)
      }
    }
    function section(title: string, kind: string) {
      const group = document.createElement("div")
      group.className = "modelGroup " + kind
      group.setAttribute("role", "group")
      group.setAttribute("aria-label", title)
      group.append(span("groupTitle", title))
      models.append(group)
      return group
    }
    models.firstElementChild!.toggleAttribute("hidden", !listening)
    const native = listening ? models : section("Native audio", "nativeAudio")
    const textOnly = listening ? models : section("Requires listening model", "textOnly")
    for (const model of list) {
      const text = span("modelName", model.name)
      const provider = model.id.split("/")[0]
      const radio = option(model.audio ? native : textOnly, model.id, model === current, text)
      ;(header ? text : radio.parentElement!).append(span("providerName", provider))
      radio.parentElement!.dataset.provider = provider
      radio.onchange = () => {
        const saved = draftLevels.get(`${listening}:${model.id}`) ?? remembered.get(model.id) ?? ""
        choose(model, model.variants.includes(saved) ? saved : "")
      }
    }
    if (!current && id) option(models, id, true, span("modelName", `${id} (unavailable)`), true)
    if (current && (variants.length || variant)) {
      for (const value of ["", ...variants]) {
        const radio = option(levels, value, variant === value, effort(value))
        radio.onchange = () => choose(current, value)
      }
      if (missing) option(levels, variant, true, span("modelName", `${variant} (unavailable)`), true)
    } else {
      levels.append(span("noLevels", "No reasoning levels"))
    }
    models.append(empty)
    filter(query)
    if (focused === models || focused === levels) {
      focused.querySelector<HTMLInputElement>("input:checked")?.focus({ preventScroll: true })
    }
  }

  function reveal() {
    for (const group of [models, levels]) {
      const row = group.querySelector("label:not([hidden]) input:checked")?.parentElement
      const top = row ? row.offsetTop - (group.clientHeight - row.offsetHeight) / 2 : 0
      group.scrollTop = top < 36 ? 0 : top
    }
  }
  return { render, reveal, back, openModel: (backLabel?: string) => navigate(false, backLabel) }
}

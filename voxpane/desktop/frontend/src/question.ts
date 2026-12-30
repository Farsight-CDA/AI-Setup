import { approvalView, type Approval } from "./approval"

type Field = { key: string; title: string; text: string; multiple: boolean; options: { value: string; text: string }[] }
// Instead of fields, it can be something to approve.
export interface Question { id: string; fields: Field[]; approval?: Approval }
// Recordings stay in the native app until the whole question is submitted. Only their keys are listed here.
export type Reply = { answer: Record<string, string | string[]>; voice: string[] }
export type Draft = { id: string; key: string }

type Hooks = {
  submit: (id: string, reply: Reply) => Promise<void>
  // Opens a page of Gatepane in the browser.
  website: (link: string) => Promise<void>
  discard: (draft: Draft) => Promise<void>
  // The step a new recording would answer.
  step?: (draft: Draft | null) => void
  // Opened, collapsed, replaced or settled.
  change?: () => void
}

const eye = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>`

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = "") {
  const node = document.createElement(tag)
  node.className = className
  node.textContent = text
  return node
}

// Questions from the agent, one at a time, in a dialog over the current answer.
export function questions(panel: HTMLElement, mic: HTMLButtonElement, { submit, website, discard, step: moved, change }: Hooks) {
  panel.innerHTML = `<div class="question-dialog" role="dialog" aria-label="Question from the agent">
    <div class="question-head">
      <b>Question</b>
      <button class="question-back" aria-label="Previous question">‹</button>
      <div class="question-steps"></div>
      <button class="question-forward" aria-label="Next question">›</button>
      <span class="question-count"></span>
      <button class="question-peek" title="Show page" aria-label="Show page">${eye}<span>Show page</span></button>
    </div>
    <div class="question-fields"></div>
    <span class="question-error" role="alert"></span>
    <div class="question-actions">
      <span class="question-wave" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
      <span class="question-hint"></span>
      <button class="question-discard" aria-label="Discard recording">Discard</button>
      <button class="question-deny">Deny</button>
      <button class="question-send"></button>
    </div>
  </div>
  <button class="question-chip"><i aria-hidden="true">?</i><span><b></b><small></small></span><strong>Answer</strong></button>`
  const $ = <T extends HTMLElement = HTMLElement>(name: string) => panel.querySelector<T>(`.question-${name}`)!
  const dialog = $("dialog"), steps = $("steps"), list = $("fields"), error = $("error"), chip = $("chip")
  const back = $<HTMLButtonElement>("back"), forward = $<HTMLButtonElement>("forward"), confirm = $<HTMLButtonElement>("send")
  mic.classList.add("question-mic")
  $("actions").prepend(mic)

  let current: Question | null = null
  let settled = ""
  let step = 0
  let live = false
  let note = ""
  // The next question can appear before the previous submission finishes.
  let submitting = false
  let replies = new Map<string, Set<string> | "voice">()
  let span = (): string | undefined => undefined

  const field = () => current!.fields[step]
  const last = () => step === current!.fields.length - 1

  async function decide(decision: "approve" | "deny") {
    if (!current?.approval || submitting) return
    const { id, approval } = current
    const limit = decision === "approve" ? span() : undefined
    if (approval.strict && decision === "approve") $("hint").textContent = "Touch your YubiKey"
    await deliver(id, { answer: { decision, ...(limit && { for: limit }) }, voice: [] })
    if (current?.id === id) update()
  }

  async function send() {
    if (!current || submitting) return
    const { id, fields } = current
    const reply: Reply = { answer: {}, voice: [] }
    for (const { key, multiple } of fields) {
      const value = replies.get(key)
      if (value === "voice") reply.voice.push(key)
      else if (value) reply.answer[key] = multiple ? [...value] : [...value][0]
    }
    await deliver(id, reply)
  }

  async function deliver(id: string, reply: Reply) {
    error.textContent = ""
    submitting = dialog.inert = true
    try {
      await submit(id, reply)
      settle(id)
    } catch (e) {
      if (current?.id === id) {
        error.textContent = String(e)
        // Make room for it.
        change?.()
      }
    } finally {
      submitting = dialog.inert = false
    }
  }

  // A read that started before the reply can still contain this question.
  function settle(id: string) {
    settled = id
    if (current?.id === id) render(null)
  }

  function go(next: number) {
    if (!current || dialog.inert || live || next < 0 || next >= current.fields.length) return
    step = next
    update()
    moved?.({ id: current.id, key: field().key })
  }

  // What a recording would answer. Nobody approves by voice.
  function draft(): Draft | null {
    return current && !current.approval ? { id: current.id, key: field().key } : null
  }

  function peek(collapsed: boolean) {
    panel.classList.toggle("collapsed", collapsed)
    moved?.(collapsed ? null : draft())
    change?.()
  }

  async function choose({ key, multiple }: Field, value?: string) {
    if (!current || dialog.inert || live) return
    const previous = replies.get(key)
    // Both Discard and choosing an option replace the recording kept by the native app.
    if (previous === "voice") {
      const question = current
      error.textContent = ""
      dialog.inert = true
      try {
        await discard({ id: question.id, key })
      } catch (e) {
        if (current === question) error.textContent = String(e)
        return
      } finally {
        if (current === question) dialog.inert = false
      }
      if (current !== question) return
      replies.delete(key)
    }
    if (value === undefined) return update()
    const values = new Set(multiple && previous !== "voice" ? previous : [])
    if (!values.delete(value)) values.add(value)
    if (values.size) replies.set(key, values)
    else replies.delete(key)
    update()
    if (multiple) return
    if (current.fields.length === 1) void send()
    else if (!last()) go(step + 1)
  }

  function build(item: Field) {
    const group = element("div", "question-field")
    group.setAttribute("role", "group")
    group.setAttribute("aria-label", item.text || item.title)
    group.append(element("p", "question-text", item.text || item.title))
    if (item.multiple) group.append(element("small", "", "Select one or more"))
    const options = element("div", "question-options")
    for (const { value, text } of item.options) {
      const button = element("button", "question-option")
      const label = element("b", "", value.replace(/\s*\(recommended\)$/i, ""))
      if (label.textContent !== value) label.append(element("i", "", "Recommended"))
      button.append(label)
      if (text) button.append(element("span", "", text))
      button.classList.toggle("multiple", item.multiple)
      button.dataset.value = value
      button.onclick = () => choose(item, value)
      options.append(button)
    }
    options.onscroll = () => fade(options)
    sizes.observe(options)
    group.append(options)
    return group
  }

  const sizes = new ResizeObserver(entries => { for (const { target } of entries) fade(target) })
  function fade(options: Element) {
    options.classList.toggle("more", options.scrollHeight - options.scrollTop - options.clientHeight > 2)
  }

  function update() {
    const approval = current?.approval
    panel.classList.toggle("approving", !!approval)
    panel.classList.toggle("strict", !!approval?.strict)
    dialog.querySelector(".question-head > b")!.textContent = approval?.from ?? "Question"
    dialog.setAttribute("aria-label", approval ? "Approval" : "Question from the agent")
    chip.querySelector("strong")!.textContent = approval ? "Look" : "Answer"
    if (!current) return
    const { fields } = current
    if (approval) {
      panel.classList.remove("many", "spoken")
      confirm.hidden = confirm.disabled = false
      confirm.textContent = approval.strict ? "Approve with YubiKey" : "Approve"
      $("discard").hidden = true
      $("hint").textContent = ""
      chip.querySelector("b")!.textContent = approval.title
      chip.querySelector("small")!.textContent = "Waiting for your approval"
      return
    }
    const many = fields.length > 1
    panel.classList.toggle("many", many)
    panel.classList.toggle("live", live)
    fields.forEach(({ key }, i) => {
      const group = list.children[i]
      const value = replies.get(key)
      group.classList.toggle("away", i !== step)
      for (const option of group.querySelectorAll<HTMLElement>(".question-option")) {
        option.setAttribute("aria-pressed", String(value instanceof Set && value.has(option.dataset.value!)))
      }
      const mark = steps.children[i]
      mark.classList.toggle("answered", !!value)
      mark.setAttribute("aria-label", `Question ${i + 1}${value ? ", answered" : ""}`)
      if (i === step) mark.setAttribute("aria-current", "step")
      else mark.removeAttribute("aria-current")
    })
    back.disabled = step === 0
    forward.disabled = last()
    $("count").textContent = `${step + 1} of ${fields.length}`
    const spoken = !live && replies.get(field().key) === "voice"
    panel.classList.toggle("spoken", spoken)
    $("discard").hidden = !spoken
    confirm.hidden = live || (last() ? !many && !field().multiple : !field().multiple && !replies.has(field().key))
    confirm.textContent = !last() ? "Next" : many ? "Send all" : "Send"
    confirm.disabled = last() && !replies.size
    $("hint").textContent = spoken ? "Answered by voice" : live ? note || (many ? "Answers this question" : "Listening")
      : confirm.hidden ? "Hold to answer by voice" : "Hold to talk"
    chip.querySelector("b")!.textContent = field().text || field().title
    chip.querySelector("small")!.textContent = many ? `Question ${step + 1} of ${fields.length}` : "Waiting for your answer"
  }

  // Without a page behind it the question takes the place of the answer.
  function render(next: Question | null | undefined, page = true) {
    if (next?.id === settled || !(next?.approval || next?.fields.length)) next = null
    const bare = !!next && !page
    if (current?.id === next?.id && panel.classList.contains("bare") === bare) return
    panel.classList.toggle("bare", bare)
    const label = bare ? "Minimize" : "Show page"
    $("peek").title = label
    $("peek").setAttribute("aria-label", label)
    $("peek").querySelector("span")!.textContent = label
    if (current?.id !== next?.id) {
      current = next ?? null
      step = 0
      replies = new Map()
      error.textContent = ""
      panel.classList.remove("collapsed")
      dialog.inert = submitting
      sizes.disconnect()
      if (current?.approval) {
        const { view, scroll, span: chosen } = approvalView(current.approval, link => { website(link).catch(e => { error.textContent = String(e) }) })
        scroll.onscroll = () => fade(scroll)
        sizes.observe(scroll)
        span = chosen
        list.replaceChildren(view)
      } else list.replaceChildren(...current?.fields.map(build) ?? [])
      steps.replaceChildren(...current?.fields.map((_, i) => {
        const mark = element("button", "")
        mark.onclick = () => go(i)
        return mark
      }) ?? [])
      update()
      moved?.(draft())
    }
    panel.hidden = !current
    change?.()
  }

  back.onclick = () => go(step - 1)
  forward.onclick = () => go(step + 1)
  $("deny").onclick = () => void decide("deny")
  confirm.onclick = () => current?.approval ? void decide("approve") : last() ? void send() : go(step + 1)
  $("discard").onclick = () => { if (current) void choose(field()) }
  $("peek").onclick = () => peek(true)
  chip.onclick = () => peek(false)

  return {
    render,
    settle,
    go: (delta: number) => go(step + delta),
    live(value: boolean, text = "") {
      live = value
      note = text
      update()
    },
    // The native app kept a recording for one of several questions.
    take({ id, key }: Draft) {
      if (current?.id !== id) return
      replies.set(key, "voice")
      update()
      if (field().key === key && !last()) go(step + 1)
    },
    get draft() { return draft() },
    get multipart() { return !!current && current.fields.length > 1 },
    // Some parts were answered by voice but not sent yet.
    get recorded() { return !!current && [...replies.values()].includes("voice") },
    // Covers the page, unlike the collapsed bar or a question without a page.
    get covers() { return !!current && !panel.classList.contains("collapsed") && !panel.classList.contains("bare") },
    // The height needed to show every option without scrolling.
    get height() {
      if (!current) return 0
      if (panel.classList.contains("collapsed")) return panel.offsetHeight
      const scrolled = [...list.querySelectorAll(".question-options")].map(o => [o, o.scrollTop] as const)
      dialog.style.cssText = "max-height: none; height: auto"
      const height = dialog.offsetHeight
      dialog.style.cssText = ""
      for (const [options, top] of scrolled) options.scrollTop = top
      return height
    },
  }
}

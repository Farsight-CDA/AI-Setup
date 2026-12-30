import { afterAll, expect, mock, test } from "bun:test"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Resolve from the plugin so a second SDK installation cannot bypass the service mocks.
const pluginModule = name => Bun.resolveSync(name, join(import.meta.dir, "../plugin/voxpane"))
const identity = value => value
mock.module(pluginModule("@opencode/plugin"), () => ({
  Plugin: { define: identity },
}))
mock.module(pluginModule("@opencode/plugin/rpc"), () => ({ Rpc: { define: identity } }))
const listMessages = mock()
mock.module(pluginModule("@opencode/client/service"), () => ({ Service: { discover: async () => ({ url: "local" }), headers: () => ({}) } }))
const service = { message: { list: listMessages } }
mock.module(pluginModule("@opencode/client"), () => ({ OpenCode: { make: () => service } }))

const data = await mkdtemp(join(tmpdir(), "voxpane-data-"))
afterAll(() => rm(data, { recursive: true, force: true }))
async function scratch() {
  const directory = join(data, "opencode/scratch", crypto.randomUUID())
  await mkdir(directory, { recursive: true })
  return { directory }
}
const voiceInfo = id => ({ id, projectID: "scratch-test", metadata: { voxpane: { voiceSessionID: id } } })
const idleSession = { active: async () => ({}), inbox: { list: async () => [] } }
const original = process.env.XDG_DATA_HOME
process.env.XDG_DATA_HOME = data
const plugin = (await import("../plugin/voxpane/index.ts")).default
const { rpc } = await import("../plugin/voxpane/rpc.ts")
const { answerManifest, createSnapshot } = await import("../plugin/voxpane/artifacts.ts")
if (original === undefined) delete process.env.XDG_DATA_HOME
else process.env.XDG_DATA_HOME = original
const context = { signal: new AbortController().signal }
const mediaRefs = { headers: { "x-opencode-capabilities": "experimental-media-uri" } }

const uploads = join(data, "voxpane/uploads")
const sha256 = content => new Bun.CryptoHasher("sha256").update(content).digest("hex")
// Uploads a content as a single part, like a client does with OpenCode's file API.
async function part(content) {
  await mkdir(uploads, { recursive: true })
  await writeFile(join(uploads, sha256(content)), content)
  return [sha256(content)]
}
const ogg = await part("OggS")

async function validate(schema, value) {
  const result = await schema["~standard"].validate(value)
  if (result.issues) throw Error(JSON.stringify(result.issues))
  return result.value
}

test("voice_update mixes status, history and isolated errors in request order", async () => {
  const { handlers, dispose } = await location()
  const model = { providerID: "test", id: "audio", variant: "high" }
  service.session = {
    get: async ({ sessionID }) => {
      if (sessionID === "ses_gone") throw { _tag: "SessionNotFoundError", message: "Session not found: ses_gone" }
      return { ...voiceInfo(sessionID), model, title: sessionID, time: {} }
    },
    ...idleSession,
  }
  service.experimental = { job: { list: async () => [] } }
  listMessages.mockResolvedValue({ data: [
    { type: "idle", id: "msg_done", outcome: "succeeded", time: { created: 2000 } },
    { type: "assistant", id: "msg_answer", model, finish: "stop", content: [{ type: "text", text: "Hello" }], time: { created: 1000, completed: 1900 } },
    { type: "user", metadata: { voxpane: true }, time: { created: 0 } },
  ], cursor: {} })
  try {
    const { sessions } = await handlers.voice_update({ sessions: [
      { id: "ses_a" }, { id: "ses_b", after: "missing" }, { id: "ses_c", after: "" },
      { id: "ses_d", after: "msg_done" }, { id: "ses_gone" },
    ] }, context)
    const state = expect.any(String)
    expect(sessions[0]).toEqual({ id: "ses_a", state, title: "ses_a", model: "test/audio#high",
      busy: false, question: null, lastAnswerId: "msg_answer" })
    expect(sessions[1]).toEqual({ id: "ses_b", state, error: "Conversation checkpoint missing." })
    expect(sessions[2]).toMatchObject({ id: "ses_c", after: "msg_done", answers: [{ text: "Hello" }] })
    expect(sessions[3]).toMatchObject({ id: "ses_d", answers: [], lastAnswerId: "msg_answer" })
    expect(sessions[4]).toEqual({ id: "ses_gone", state, error: "Session not found: ses_gone", deleted: true })
    // A malformed full update must not silently become a status-only response.
    const output = rpc.methods.voice_update.output
    const manifest = { directory: "/objects", encoding: "zstd", files: [{ path: "a", hash: "abc", size: 0 }] }
    const full = { ...sessions[2], progress: [{ text: "Reading", at: 0 }], progressText: "Reading", answers: [{ ...sessions[2].answers[0], manifest }] }
    expect(await validate(output, { sessions: [full] })).toEqual({ sessions: [full] })
    await expect(validate(output, { sessions: [{ ...full, progress: ["Reading"] }] })).rejects.toThrow()
    manifest.files[0].size = -1
    await expect(validate(output, { sessions: [full] })).rejects.toThrow()
  } finally {
    dispose()
    listMessages.mockReset()
    delete service.session
    delete service.experimental
  }
})

const store = join(data, "voxpane/artifacts-v2")
const manifest = ({ sessionId, messageId }) =>
  Bun.file(join(store, "snapshots", sessionId, messageId + ".json")).json()

async function entry({ path, ...answer }) {
  const { directory, encoding, files } = await answerManifest(answer)
  expect(encoding).toBe("zstd")
  expect(directory).toBe(join(store, "objects"))
  const file = files.find(f => f.path === path)
  if (!file) throw Error("File not in snapshot")
  return { ...file, object: join(directory, file.hash.slice(0, 2), file.hash) }
}

async function readObject(input) {
  const { object, hash, size } = await entry(input)
  const bytes = Buffer.from(await Bun.zstdDecompress(await Bun.file(object).bytes()))
  expect(bytes.length).toBe(size)
  expect(new Bun.CryptoHasher("sha256").update(bytes).digest("hex")).toBe(hash)
  return bytes
}

test("CAS manifests survive edits, deletion and duplicate delivery", async () => {
  const { directory } = await scratch()
  const a = { sessionId: "ses_cas", messageId: "msg_a" }
  const b = { ...a, messageId: "msg_b" }
  const path = "video.bin"
  const file = join(directory, path)
  await writeFile(file, "first")
  await writeFile(join(directory, "__proto__"), "first")
  await writeFile(join(directory, "empty"), "")
  await Promise.all([createSnapshot(a, directory), createSnapshot(a, directory)])
  const original = await manifest(a)
  expect(original.version).toBe(2)
  const hash = new Bun.CryptoHasher("sha256").update("first").digest("hex")
  expect(original.files[path].hash).toBe(hash)
  expect(original.files.__proto__.hash).toBe(hash)
  expect((await readdir(join(store, "snapshots", a.sessionId)))).toEqual(["msg_a.json"])
  expect(await readObject({ ...a, path: "empty" })).toEqual(Buffer.alloc(0))
  await writeFile(file, "other")
  await createSnapshot(b, directory)
  expect((await manifest(b)).files[path].hash).not.toBe(hash)
  await rm(directory, { recursive: true })
  expect((await readObject({ ...a, path })).toString()).toBe("first")
  expect((await readObject({ ...b, path })).toString()).toBe("other")
})

test("voice_send delivers audio alone without staging attachments or archiving the recording", async () => {
  const workspace = await scratch()
  const sessionId = "ses_audio"
  let model = audio
  const get = async () => ({ ...voiceInfo(sessionId), location: workspace, model })
  const session = await location({}, { get }, models, workspace.directory)
  let event
  const rpc = await location({}, { get, prompt: async ({ sessionID, id, files, text, metadata, delivery }) => {
    expect(sessionID).toBe(sessionId)
    expect(delivery).toBe("steer")
    expect(files).toEqual([{ name: "question.ogg", uri: "data:audio/ogg;base64,T2dnUw==" }])
    event = { sessionID, messageID: id, prompt: { files, text }, metadata }
    await session.hooks.prompt(event)
    return { id }
  } }, models, "/root", "default")
  try {
    const input = { sessionId, id: "msg_audio", listener: "test/fast#low", ogg, files: [] }
    expect(await rpc.handlers.voice_send(input, context)).toEqual({ messageId: input.id, attachments: [] })
    expect(event.prompt.text).toBe("[Voxpane]")
    expect(event.metadata).toEqual({ voxpane: true, voxpaneFallbackListener: "test/fast#low" })
    // An unavailable listener does not stop native audio.
    for (const listener of ["", "test/gone"]) {
      await rpc.handlers.voice_send({ ...input, listener }, context)
      expect(event.metadata).toEqual({ voxpane: true, voxpaneFallbackListener: "test/fast" })
    }
    model = textModel
    event = undefined
    for (const listener of ["", "test/gone", "test/text", "test/fast#max"]) {
      await expect(rpc.handlers.voice_send({ ...input, listener }, context)).rejects.toThrow("Unavailable listening model")
    }
    expect(event).toBeUndefined()
    const reply = { ...input, id: "msg_reply", question: "Continue?" }
    expect(await rpc.handlers.voice_send(reply, context)).toEqual({ messageId: reply.id, attachments: [] })
    expect(event.metadata.voxpaneListener).toBe(reply.listener)
    expect(event.prompt.text).toBe(`[Voxpane] Listen to ${reply.id}.\nAnswers your question: "Continue?"`)
    expect(await readdir(workspace.directory)).toEqual([])
    expect(await Bun.file(join(store, "snapshots", sessionId, `${input.id}.json`)).exists()).toBe(false)
  } finally { rpc.dispose(); session.dispose() }
})

// Each location loads the plugin independently, as in OpenCode.
async function location(options = {}, session = {}, model = models, directory = "/workspace", projectID = "scratch-test") {
  const handlers = {}
  const tools = {}
  const hooks = {}
  const dispose = await plugin.setup({
    options, location: { directory, project: { id: projectID } }, model,
    session: { get: async ({ sessionID }) => voiceInfo(sessionID), instructions: { entry: { put: mock(async () => {}) } }, ...session, hook: (name, callback) => { hooks[name] = callback } },
    permission: { hook: (name, callback) => { hooks[name] = callback } },
    tool: { transform: callback => callback({ add: tool => { tools[tool.name] = tool } }) },
    rpc: { register: (definition, callbacks) => {
      for (const [name, { input, output }] of Object.entries(definition.methods)) {
        handlers[name] = async (value, ctx) => {
          const result = await callbacks[name](await validate(input, value), ctx)
          return validate(output, result)
        }
      }
    } },
  })
  return { handlers, tools, hooks, dispose: () => dispose?.() }
}

const capabilities = { input: ["audio"], output: ["text"], tools: true }
const audio = {
  providerID: "test", id: "fast", name: "Fast", enabled: true, type: "chat", variants: [{ id: "low" }],
  package: "@opencode/ai/providers/openai-compatible", capabilities,
}
const textModel = { ...audio, id: "text", capabilities: { ...capabilities, input: ["text"] } }
const models = { list: async () => ({ data: [audio, textModel] }) }

test("voice turns deny approval prompts and preserve question permissions, manual turns and forks", async () => {
  const get = async ({ sessionID }) => ({ ...voiceInfo("original"), id: sessionID })
  const messages = []
  const context = mock(async () => messages)
  const { hooks, dispose } = await location({}, { context, get })
  const check = async (effect, action = "shell", sessionID = "original") => {
    const event = { effect, action, sessionID }
    await hooks.evaluate(event)
    return event.effect
  }
  try {
    const prompt = { text: "[Voxpane]", files: [{ name: "question.wav" }] }
    const event = { prompt, sessionID: "original", metadata: { existing: 1 } }
    await hooks.prompt(event)
    expect(event.metadata).toEqual({ existing: 1, voxpane: true })
    messages.push({ type: "user", metadata: event.metadata }, { type: "assistant" })
    expect(await check("allow")).toBe("allow")
    expect(context).not.toHaveBeenCalled()
    expect(await check("ask")).toBe("deny")
    expect(await check("ask", "read")).toBe("deny")
    expect(await check("allow", "question")).toBe("allow")
    expect(await check("ask", "question")).toBe("ask")
    expect(await check("deny", "question")).toBe("deny")
    const spoken = { sessionID: "original", prompt: { ...prompt, text: "[Voxpane]" }, metadata: { voxpaneQuestion: 'Push "now"?' } }
    await hooks.prompt(spoken)
    expect(spoken.metadata.voxpane).toBe(true)
    expect(spoken.prompt.text).toBe('[Voxpane]\nAnswers your question: "Push \\"now\\"?"')
    const manual = { sessionID: "original", prompt: { text: "Queued manual prompt" } }
    await hooks.prompt(manual)
    expect(manual.metadata.voxpane).toBe(false)
    expect(await check("ask")).toBe("deny")
    messages.push({ type: "idle" })
    expect(await check("ask")).toBe("ask")
    messages.splice(0, messages.length, { type: "compaction" })
    listMessages.mockReset()
    listMessages.mockResolvedValueOnce({ data: messages, cursor: { next: "older" } })
      .mockResolvedValueOnce({ data: [{ type: "user", metadata: event.metadata }], cursor: { next: "unused" } })
      .mockResolvedValueOnce({ data: [{ type: "idle" }, { type: "user", metadata: event.metadata }], cursor: { next: "unused" } })
    expect(await check("ask")).toBe("deny")
    expect(await check("ask")).toBe("ask")
    expect(listMessages).toHaveBeenCalledTimes(3)
    for (const [, options] of listMessages.mock.calls) expect(options.headers).toEqual(mediaRefs.headers)
    messages.push({ type: "user", metadata: manual.metadata })
    expect(await check("ask")).toBe("ask")
    expect(await check("allow", "question")).toBe("allow")
    expect(await check("ask", "read", "fork")).toBe("ask")
    const other = { sessionID: "other", prompt }
    await hooks.prompt(other)
    expect(other.metadata).toBeUndefined()
  } finally {
    dispose()
  }
})

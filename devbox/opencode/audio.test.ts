import { expect, test } from "bun:test"
import { Media, Message } from "@opencode/ai/effect"
import { boundMedia } from "@opencode/core/session/model-request"

const clip = (i: number) =>
  Message.user({ type: "media", media: Media.base64("AAAA", "audio/ogg"), filename: `${i}.ogg` })

test("keeps the voice history prefix stable between 48-to-16 cuts", () => {
  const history = Array.from({ length: 82 }, (_, i) => clip(i))
  const at = (n: number) => boundMedia(history.slice(0, n))
  expect(at(48)).toEqual(history.slice(0, 48))
  const first = at(49)
  expect(first.slice(0, 33).every((m) => m.content[0]?.type === "text")).toBe(true)
  expect(first.slice(33)).toEqual(history.slice(33, 49))
  expect(at(81)).toEqual([...first, ...history.slice(49, 81)])
  const second = at(82)
  expect(second.slice(0, 66).every((m) => m.content[0]?.type === "text")).toBe(true)
  expect(second.slice(66)).toEqual(history.slice(66))
  expect(history.every((m) => m.content[0]?.type === "media")).toBe(true)
})

test("honors learned audio limits", () => {
  const capped = boundMedia([clip(0), clip(1), clip(2)], { counts: { audio: { trigger: 2, target: 1 } } })
  expect(capped.map((m) => m.content[0]?.type)).toEqual(["text", "text", "media"])
})

test("still trims inline audio from over 60 MiB down to 30 MiB", () => {
  const large = Message.user({ type: "media", media: Media.base64("A".repeat(15 * 1024 * 1024), "audio/wav") })
  const four = [large, large, large, large]
  expect(boundMedia(four)).toBe(four)
  const trimmed = boundMedia([...four, clip(4)])
  expect(trimmed.map((m) => m.content[0]?.type)).toEqual(["text", "text", "text", "media", "media"])
})

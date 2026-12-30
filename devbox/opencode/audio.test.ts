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


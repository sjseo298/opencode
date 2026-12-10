import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { GeminiRules } from "../../src/antigravity/gemini-rules"

async function freshHome() {
  const home = await mkdtemp(path.join(tmpdir(), "gemini-rules-"))
  return {
    home,
    async [Symbol.asyncDispose]() {
      await rm(home, { recursive: true, force: true })
    },
  }
}

test("sync creates ~/.gemini/config/GEMINI.md with the canonical content", async () => {
  await using home = await freshHome()
  const first = await GeminiRules.sync({ home: home.home, env: {} })
  expect(first.skipped).toBe(false)
  const primary = path.join(home.home, ".gemini", "config", "GEMINI.md")
  expect(first.written).toEqual([primary])
  expect(await readFile(primary, "utf8")).toBe(GeminiRules.GEMINI_RULES_MARKDOWN)
})

test("sync is idempotent and only rewrites drifted files", async () => {
  await using home = await freshHome()
  await GeminiRules.sync({ home: home.home, env: {} })
  const second = await GeminiRules.sync({ home: home.home, env: {} })
  expect(second.written).toEqual([])
  expect(second.unchanged.length).toBe(1)

  const primary = path.join(home.home, ".gemini", "config", "GEMINI.md")
  await writeFile(primary, "manual drift\n")
  const third = await GeminiRules.sync({ home: home.home, env: {} })
  expect(third.written).toEqual([primary])
  expect(await readFile(primary, "utf8")).toBe(GeminiRules.GEMINI_RULES_MARKDOWN)
})

test("sync refreshes the legacy ~/.gemini/GEMINI.md only when it already exists", async () => {
  await using home = await freshHome()
  await GeminiRules.sync({ home: home.home, env: {} })
  const legacy = path.join(home.home, ".gemini", "GEMINI.md")
  expect(await readFile(legacy, "utf8").catch(() => undefined)).toBeUndefined()

  await writeFile(legacy, "old rules\n")
  const again = await GeminiRules.sync({ home: home.home, env: {} })
  expect(again.written).toEqual([legacy])
  expect(await readFile(legacy, "utf8")).toBe(GeminiRules.GEMINI_RULES_MARKDOWN)
})

test("OPENCODE_GEMINI_SYNC opt-out leaves the filesystem untouched", async () => {
  await using home = await freshHome()
  const skipped = await GeminiRules.sync({ home: home.home, env: { OPENCODE_GEMINI_SYNC: "off" } })
  expect(skipped).toEqual({ skipped: true, written: [], unchanged: [] })
  await mkdir(path.join(home.home, ".gemini"), { recursive: true })
  expect((await GeminiRules.targets(home.home)).primary).toBe(path.join(home.home, ".gemini", "config", "GEMINI.md"))
  expect(await readFile(path.join(home.home, ".gemini", "config", "GEMINI.md"), "utf8").catch(() => undefined)).toBeUndefined()
})

test("canonical rules cover the required Antigravity integration clauses", () => {
  const content = GeminiRules.GEMINI_RULES_MARKDOWN
  expect(content).toContain("opencode-objectives")
  expect(content).toContain("objectives_get_protocol_guide")
  expect(content).toContain("ARCHITECTURE.md")
  expect(content).toContain("AGENTS.md")
  expect(content).toContain("sesión más reciente como primera opción")
  expect(content).toContain("objectives_post_message")
  expect(content).toContain("objectives_present_plan")
  expect(content).toContain("OPENCODE_SESSION_ID")
  expect(content).toContain("OPENCODE_SESSION_DIRECTORY")
  expect(content).toContain("objectives_get_conversation")
})

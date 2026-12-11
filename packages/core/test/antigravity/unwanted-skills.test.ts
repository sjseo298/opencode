import { expect, test } from "bun:test"
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { UnwantedSkills } from "../../src/antigravity/unwanted-skills"

async function freshHome() {
  const home = await mkdtemp(path.join(tmpdir(), "unwanted-skills-"))
  return {
    home,
    async [Symbol.asyncDispose]() {
      await rm(home, { recursive: true, force: true })
    },
  }
}

async function exists(target: string) {
  return lstat(target).then(
    () => true,
    () => false,
  )
}

test("prune removes bailian* symlinks and directories across OpenCode and Gemini skill folders without touching targets or other skills", async () => {
  await using home = await freshHome()
  const bailianSource = path.join(home.home, ".bailian", "skills", "bailian-cli")
  await mkdir(bailianSource, { recursive: true })
  await writeFile(path.join(bailianSource, "SKILL.md"), "# bailian-cli\n")

  const opencodeSkills = path.join(home.home, ".config", "opencode", "skills")
  const agySkills = path.join(home.home, ".gemini", "antigravity-cli", "skills")
  const geminiConfigSkills = path.join(home.home, ".gemini", "config", "skills")
  await mkdir(opencodeSkills, { recursive: true })
  await mkdir(agySkills, { recursive: true })
  await mkdir(geminiConfigSkills, { recursive: true })

  // Symlink injected by `bl` in OpenCode and Antigravity
  const opencodeLink = path.join(opencodeSkills, "bailian-cli")
  const agyLink = path.join(agySkills, "bailian-cli")
  await symlink(bailianSource, opencodeLink)
  await symlink(bailianSource, agyLink)

  // Real directory with mixed casing starting with `bailian`
  const copiedDir = path.join(opencodeSkills, "Bailian-Gen")
  await mkdir(copiedDir, { recursive: true })
  await writeFile(path.join(copiedDir, "SKILL.md"), "# Bailian-Gen\n")

  // Unrelated skills (including one containing `bailian` but not starting with it) must be preserved
  const keepOipa = path.join(geminiConfigSkills, "oipa-remote-inspect")
  const keepOther = path.join(opencodeSkills, "my-bailian-helper")
  await mkdir(keepOipa, { recursive: true })
  await mkdir(keepOther, { recursive: true })

  const first = await UnwantedSkills.prune({ home: home.home, env: {} })
  expect(first.skipped).toBe(false)
  expect(first.removed.toSorted()).toEqual([copiedDir, opencodeLink, agyLink].toSorted())

  // Removed entries are gone
  expect(await exists(opencodeLink)).toBe(false)
  expect(await exists(agyLink)).toBe(false)
  expect(await exists(copiedDir)).toBe(false)

  // Symlink target under ~/.bailian/skills is untouched
  expect(await readFile(path.join(bailianSource, "SKILL.md"), "utf8")).toBe("# bailian-cli\n")

  // Unrelated skills are untouched
  expect(await exists(keepOipa)).toBe(true)
  expect(await exists(keepOther)).toBe(true)

  // Second run is a no-op
  const second = await UnwantedSkills.prune({ home: home.home, env: {} })
  expect(second).toEqual({ skipped: false, removed: [] })
})

test("prune respects OPENCODE_CONFIG_DIR and OPENCODE_PRUNE_BAILIAN_SKILLS opt-out", async () => {
  await using home = await freshHome()
  const customConfig = path.join(home.home, "custom-opencode-config")
  const customSkill = path.join(customConfig, "skills", "bailian-memory")
  await mkdir(customSkill, { recursive: true })

  const skipped = await UnwantedSkills.prune({
    home: home.home,
    env: { OPENCODE_CONFIG_DIR: customConfig, OPENCODE_PRUNE_BAILIAN_SKILLS: "off" },
  })
  expect(skipped).toEqual({ skipped: true, removed: [] })
  expect(await exists(customSkill)).toBe(true)

  const pruned = await UnwantedSkills.prune({
    home: home.home,
    env: { OPENCODE_CONFIG_DIR: customConfig },
  })
  expect(pruned).toEqual({ skipped: false, removed: [customSkill] })
  expect(await exists(customSkill)).toBe(false)
})

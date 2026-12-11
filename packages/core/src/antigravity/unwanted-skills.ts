export * as UnwantedSkills from "./unwanted-skills"

import fs from "fs"
import path from "path"
import { Global } from "@opencode/util/global"

/**
 * Skill name prefixes pruned on every real OpenCode server startup.
 *
 * Alibaba's `bl` CLI re-injects `bailian-*` symlinks into OpenCode and Antigravity/Gemini skill
 * directories whenever it runs. Removing matching entries inside each skills folder removes only
 * the symlink (or copied skill directory) without touching `~/.bailian/skills` or unrelated skills.
 */
export const UNWANTED_SKILL_PREFIXES = ["bailian"] as const

export type PruneResult = {
  readonly skipped: boolean
  /** Absolute paths of removed skill symlinks or directories. */
  readonly removed: ReadonlyArray<string>
}

function disabled(env: NodeJS.ProcessEnv) {
  const value = (env.OPENCODE_PRUNE_BAILIAN_SKILLS ?? "").toLowerCase()
  return value === "0" || value === "false" || value === "off"
}

export function matchesPrefix(name: string, prefixes: ReadonlyArray<string> = UNWANTED_SKILL_PREFIXES) {
  const lower = name.toLowerCase()
  return prefixes.some((prefix) => lower.startsWith(prefix.toLowerCase()))
}

/** Skill directories scanned by OpenCode and Antigravity/Gemini where `bl` re-inserts skills. */
export function directories(
  input: { home?: string; config?: string; env?: NodeJS.ProcessEnv } = {},
): ReadonlyArray<string> {
  const env = input.env ?? process.env
  const home = input.home ?? Global.Path.home
  const config =
    input.config ??
    env.OPENCODE_CONFIG_DIR ??
    (input.home ? path.join(home, ".config", "opencode") : Global.Path.config)
  const candidates = [
    path.join(config, "skills"),
    path.join(config, "skill"),
    path.join(home, ".opencode", "skills"),
    path.join(home, ".agents", "skills"),
    path.join(home, ".claude", "skills"),
    path.join(home, ".gemini", "antigravity-cli", "skills"),
    path.join(home, ".gemini", "skills"),
    path.join(home, ".gemini", "antigravity", "skills"),
    path.join(home, ".gemini", "config", "skills"),
  ]
  return Array.from(new Set(candidates.map((dir) => path.resolve(dir))))
}

/**
 * Idempotently removes skill entries (symlinks or directories) matching `prefixes` from OpenCode
 * and Antigravity/Gemini skill directories. Only removes the entry inside the skills folder —
 * never follows symlinks into their target (e.g. `~/.bailian/skills`).
 */
export async function prune(
  input: {
    home?: string
    config?: string
    env?: NodeJS.ProcessEnv
    prefixes?: ReadonlyArray<string>
  } = {},
): Promise<PruneResult> {
  const env = input.env ?? process.env
  if (disabled(env)) return { skipped: true, removed: [] }
  const prefixes = input.prefixes ?? UNWANTED_SKILL_PREFIXES
  const removed: string[] = []
  for (const dir of directories(input)) {
    const entries = await fs.promises.readdir(dir).catch(() => undefined)
    if (!entries) continue
    for (const name of entries) {
      if (!matchesPrefix(name, prefixes)) continue
      const target = path.join(dir, name)
      await fs.promises.rm(target, { recursive: true, force: true })
      removed.push(target)
    }
  }
  return { skipped: false, removed }
}

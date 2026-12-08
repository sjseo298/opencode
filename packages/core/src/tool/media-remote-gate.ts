export * as MediaRemoteGate from "./media-remote-gate.js"

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { ToolFailure } from "@opencode/ai/effect"
import type { Document, Entry } from "@opencode/schema/config"
import { MediaGate } from "@opencode/schema/media-gate"
import type { Tool } from "@opencode/schema/tool"
import { Effect, Semaphore } from "effect"
import type { Config } from "../config.js"
import type { Form } from "../form.js"
import type { Model } from "../model.js"
import { Permission } from "../permission.js"
import type { Provider } from "../provider.js"
import type { Session } from "../session.js"
import type { SessionMessage } from "../session/message.js"
import type { SessionSchema } from "../session/schema.js"
import { QuestionTool } from "./plugin/question.js"

const gateLock = Semaphore.makeUnsafe(1)

export interface EnforceServices {
  readonly config: Config.Interface
  readonly forms: Form.Interface
  readonly providers: Provider.Interface
  readonly sessions: Pick<Session.Interface, "get" | "setMetadata"> & {
    readonly messages?: Session.Interface["messages"]
  }
}

export interface EnforceInput {
  readonly kind: MediaGate.MediaKind
  readonly model: Model.Info
  readonly variant?: Model.VariantID
  readonly available: readonly Model.Info[]
  readonly compatibleLocal?: (model: Model.Info) => boolean
  readonly preferLocal?: (model: Model.Info) => boolean
  readonly operation?: "create" | "edit"
  readonly sourceImages?: readonly string[]
  readonly prompt: string
  readonly sessionID: SessionSchema.ID
  readonly tool: { readonly messageID: SessionMessage.ID; readonly id: Tool.CallID }
}

/**
 * Resolves the default directory for generated media when `path` is omitted:
 * 1. `OPENCODE_MEDIA_DIR` (cross-platform env var for Windows, Linux and macOS)
 * 2. User's `Downloads` folder (`XDG_DOWNLOAD_DIR` or `path.join(os.homedir(), "Downloads")`, if it exists)
 * 3. `fallbackDir` (the session's current repository/workspace directory)
 */
export function defaultMediaOutputDir(fallbackDir: string, env: Record<string, string | undefined> = process.env): string {
  const configured = env.OPENCODE_MEDIA_DIR?.trim()
  if (configured) return path.resolve(configured)
  const xdgDownloads = env.XDG_DOWNLOAD_DIR?.trim()
  if (xdgDownloads && isExistingDirectory(xdgDownloads)) return path.resolve(xdgDownloads)
  const downloads = path.join(os.homedir(), "Downloads")
  if (isExistingDirectory(downloads)) return downloads
  return fallbackDir
}

function isExistingDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory()
  } catch {
    return false
  }
}

/** Builds a readable filename stem like `20261206-085133-bulma-cyberpunk-a1b2c3` when `path` is omitted. */
export function defaultMediaFilename(prompt: string, fallbackID: string, now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0")
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  const slug = prompt
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36)
    .replace(/-+$/g, "")
  const shortID = fallbackID.replace(/[^a-zA-Z0-9]/g, "").slice(-6) || "media"
  return slug ? `${stamp}-${slug}-${shortID}` : `${stamp}-${shortID}`
}

const OTHER_MODEL_REQUEST_RE =
  /\b(otr[oa]s?\s+(modelo|modelos|llm|llms|motor|generador)|diferente\s+(modelo|llm)|cambiar\s+(de\s+)?(modelo|llm)|probar\s+(con\s+)?otr[oa]|usa(r)?\s+(el\s+|la\s+)?otr[oa]|try\s+(a\s+)?(different|another)\s+(model|llm)|switch\s+(to\s+)?(another|a\s+different)?\s*(image\s+|video\s+)?(model|llm)|other\s+(model|llm))\b/i

/** True when the user's message asks to try or switch to another model/LLM without naming a specific one. */
export function requestsOtherModel(userText: string): boolean {
  return OTHER_MODEL_REQUEST_RE.test(userText)
}

/** True when the user's message already explicitly names the proposed model ID or its filename stem. */
export function mentionsModel(userText: string, model: Model.Info): boolean {
  const lower = userText.toLowerCase()
  const idLower = model.id.toLowerCase()
  if (lower.includes(idLower)) return true
  const base = path.basename(idLower, path.extname(idLower))
  return base.length >= 4 && lower.includes(base)
}

export interface ConfirmModelInput {
  readonly kind: MediaGate.MediaKind
  readonly model: Model.Info
  readonly variant?: Model.VariantID
  readonly available: readonly Model.Info[]
  readonly compatible?: (model: Model.Info) => boolean
  readonly operation?: "create" | "edit"
  readonly prompt: string
  readonly sessionID: SessionSchema.ID
  readonly tool: { readonly messageID: SessionMessage.ID; readonly id: Tool.CallID }
}

export interface ImageReviewInput {
  readonly model: Model.Info
  readonly variant?: Model.VariantID
  readonly available: readonly Model.Info[]
  readonly compatible?: (model: Model.Info) => boolean
  readonly operation: "create" | "edit"
  readonly prompt: string
  readonly prompts?: readonly string[]
  readonly width?: number
  readonly height?: number
  readonly seed?: number
  readonly cfg_scale?: number
  readonly steps?: number
  readonly negative_prompt?: string
  readonly strength?: number
  readonly sampler_name?: string
  readonly sessionID: SessionSchema.ID
  readonly tool: { readonly messageID: SessionMessage.ID; readonly id: Tool.CallID }
}

export interface ImageReviewResult {
  readonly model: Model.Info
  readonly variant?: Model.VariantID
  readonly prompt: string
  readonly prompts: readonly string[]
  readonly width?: number
  readonly height?: number
  readonly seed?: number
  readonly cfg_scale?: number
  readonly steps?: number
  readonly negative_prompt?: string
  readonly strength?: number
  readonly sampler_name?: string
  readonly note?: string
}

const SIZE_PRESETS = ["512x512", "768x768", "768x1024", "1024x768", "1024x1024"] as const

function parseWxH(raw: unknown): { readonly width: number; readonly height: number } | undefined {
  if (typeof raw !== "string") return undefined
  const match = raw.trim().toLowerCase().match(/^(\d+)\s*x\s*(\d+)$/)
  if (!match) return undefined
  const width = Number(match[1])
  const height = Number(match[2])
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return undefined
  return { width, height }
}

/**
 * Always opens an interactive review form before image generation in user-driven sessions
 * (skipped in unattended mode or programmatic calls with no user message), letting the user
 * choose the exact image model and optionally adjust the prompt, size, negative prompt, seed,
 * cfg_scale, steps, and edit strength.
 */
export const reviewImageGeneration = Effect.fn("MediaRemoteGate.reviewImageGeneration")(function* (
  input: ImageReviewInput,
  services: Pick<EnforceServices, "forms" | "providers" | "sessions">,
): Effect.fn.Return<ImageReviewResult, ToolFailure> {
  const initialPrompts = input.prompts && input.prompts.length > 0 ? input.prompts : [input.prompt]
  const isBatch = initialPrompts.length > 1
  const defaultPromptText = isBatch ? initialPrompts.join("\n") : initialPrompts[0]

  const passthrough: ImageReviewResult = {
    model: input.model,
    variant: input.variant,
    prompt: initialPrompts[0],
    prompts: initialPrompts,
    width: input.width,
    height: input.height,
    seed: input.seed,
    cfg_scale: input.cfg_scale,
    steps: input.steps,
    negative_prompt: input.negative_prompt,
    strength: input.strength,
    sampler_name: input.sampler_name,
  }

  const unattended = yield* Permission.Unattended
  if (unattended !== undefined) return passthrough

  const latestUserText = yield* readLatestUserText(services.sessions, input.sessionID)
  if (!latestUserText) return passthrough

  const pool = input.compatible ? input.available.filter(input.compatible) : [...input.available]
  const candidates = pool.length > 0 ? pool : [input.model]
  const proposedRef = formatRef(input.model, input.variant)

  const tagged = yield* Effect.forEach(candidates, (candidate) =>
    Effect.gen(function* () {
      const local = yield* isLocalProvider(services.providers, candidate.providerID)
      const ref = `${candidate.providerID}/${candidate.id}`
      const role = MediaGate.isEditImageModel(candidate) ? ", edit" : ", create"
      const isProposed = candidate.providerID === input.model.providerID && candidate.id === input.model.id
      return {
        local,
        isProposed,
        ref,
        model: candidate,
        label: `${ref} [${local ? "local" : "remote"}${role}]${isProposed ? " (sugerido)" : ""}`,
        description: candidate.name && candidate.name !== candidate.id ? candidate.name : ref,
      }
    }),
  )
  const ordered = [
    ...tagged.filter((item) => item.local),
    ...tagged.filter((item) => !item.local),
  ]

  const defaultSize =
    input.width !== undefined && input.height !== undefined ? `${input.width}x${input.height}` : undefined
  const sizeOptions = [
    ...(defaultSize && !SIZE_PRESETS.includes(defaultSize as (typeof SIZE_PRESETS)[number])
      ? [{ value: defaultSize, label: `${defaultSize} (sugerido)` }]
      : []),
    ...SIZE_PRESETS.map((preset) => ({
      value: preset,
      label: preset === defaultSize ? `${preset} (sugerido)` : preset,
    })),
  ]

  const fields: [Form.Field, ...Form.Field[]] = [
    {
      key: "model",
      title: "Modelo de imagen",
      description:
        input.operation === "edit"
          ? "Selecciona el modelo para editar la imagen (locales primero):"
          : "Selecciona el modelo para generar la imagen (locales primero):",
      type: "string" as const,
      required: true,
      custom: false,
      default: `${input.model.providerID}/${input.model.id}`,
      options: ordered.map((item) => ({
        value: item.ref,
        label: item.label,
        description: item.description,
      })),
    },
    {
      key: "prompt",
      title: isBatch ? `Prompts de generación (${initialPrompts.length} imágenes)` : "Prompt de generación",
      description: isBatch
        ? `Un prompt por línea (${initialPrompts.length} imágenes en un solo lote); revisa o ajusta antes de continuar:`
        : "Revisa o ajusta el prompt que se enviará al modelo de imágenes:",
      type: "string" as const,
      required: true,
      default: defaultPromptText,
    },
    {
      key: "size",
      title: "Resolución (WxH)",
      description:
        "Elige una resolución o escribe WxH en múltiplos de 16 (ej. 512x512 rápido ~1 min, 768x1024 retrato ~2–3 min, 1024x1024 alta ~4–5 min). Vacío = default del modelo.",
      type: "string" as const,
      required: false,
      custom: true,
      ...(defaultSize ? { default: defaultSize } : {}),
      options: sizeOptions,
    },
    {
      key: "negative_prompt",
      title: "Negative prompt (opcional)",
      description:
        "Qué evitar en la imagen (ej. blurry, low quality, deformed hands, watermark, text). Deja vacío para omitir.",
      type: "string" as const,
      required: false,
      ...(input.negative_prompt !== undefined ? { default: input.negative_prompt } : {}),
    },
    {
      key: "seed",
      title: "Seed (opcional)",
      description:
        "Entero >= 0 (ej. 42, 12345). Repetir el mismo seed mantiene la composición; déjalo vacío para una variación aleatoria nueva cada vez.",
      type: "integer" as const,
      required: false,
      minimum: 0,
      ...(input.seed !== undefined ? { default: input.seed } : {}),
    },
    {
      key: "cfg_scale",
      title: "CFG Scale / creatividad (opcional)",
      description:
        "Equivalente a temperatura en difusión: 1.0 para modelos Turbo/Flux (recomendado), 3.5–7.5 para modelos estándar (menor = más creativo/libre, mayor = más fiel al prompt). Vacío = default.",
      type: "number" as const,
      required: false,
      minimum: 0,
      ...(input.cfg_scale !== undefined ? { default: input.cfg_scale } : {}),
    },
    {
      key: "steps",
      title: "Steps (opcional)",
      description:
        "Pasos de refinamiento: 4–8 para modelos Turbo (ej. Qwen-Image-2.1 Turbo), 15–25 para modelos estándar (ej. FLUX Klein). Vacío = default del modelo.",
      type: "integer" as const,
      required: false,
      minimum: 1,
      ...(input.steps !== undefined ? { default: input.steps } : {}),
    },
    ...(input.operation === "edit"
      ? [
          {
            key: "strength",
            title: "Denoising strength (opcional, 0.0–1.0)",
            description:
              "Intensidad de cambio sobre la imagen original: 0.3–0.4 cambios sutiles, 0.5–0.7 edición equilibrada, 0.8–0.95 transformación fuerte.",
            type: "number" as const,
            required: false,
            minimum: 0,
            maximum: 1,
            ...(input.strength !== undefined ? { default: input.strength } : {}),
          },
        ]
      : []),
  ]

  const state = yield* services.forms
    .ask({
      sessionID: input.sessionID,
      title: isBatch
        ? input.operation === "edit"
          ? `Configurar edición de ${initialPrompts.length} imágenes`
          : `Configurar generación de ${initialPrompts.length} imágenes`
        : input.operation === "edit"
          ? "Configurar edición de imagen"
          : "Configurar generación de imagen",
      metadata: {
        kind: "question",
        gate: "configure_image_generation",
        [MediaGate.AUTO_APPROVE_ANSWER_KEY]: {
          model: `${input.model.providerID}/${input.model.id}`,
          prompt: defaultPromptText,
          ...(defaultSize ? { size: defaultSize } : {}),
          ...(input.negative_prompt !== undefined ? { negative_prompt: input.negative_prompt } : {}),
          ...(input.seed !== undefined ? { seed: input.seed } : {}),
          ...(input.cfg_scale !== undefined ? { cfg_scale: input.cfg_scale } : {}),
          ...(input.steps !== undefined ? { steps: input.steps } : {}),
          ...(input.operation === "edit" && input.strength !== undefined ? { strength: input.strength } : {}),
        },
        tool: input.tool,
      },
      fields,
    })
    .pipe(Effect.orDie)

  if (state.status === "cancelled") {
    if (state.message !== undefined) return yield* new ToolFailure({ message: state.message })
    return yield* Effect.die(new QuestionTool.CancelledError())
  }

  const chosenRef = typeof state.answer.model === "string" ? state.answer.model : undefined
  const chosen = ordered.find((item) => item.ref === chosenRef)
  if (!chosen) {
    return yield* new ToolFailure({ message: `Invalid model selection "${chosenRef ?? ""}".` })
  }

  const chosenVariant = chosen.isProposed ? input.variant : undefined
  const finalRef = formatRef(chosen.model, chosenVariant)
  const rawEditedPrompt = typeof state.answer.prompt === "string" ? state.answer.prompt : ""
  const editedPrompts = isBatch
    ? rawEditedPrompt
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    : rawEditedPrompt.trim().length > 0
      ? [rawEditedPrompt.trim()]
      : []
  const finalPrompts = editedPrompts.length > 0 ? editedPrompts : initialPrompts
  const editedPrompt = finalPrompts[0]
  const parsedSize = parseWxH(state.answer.size)
  const editedNegative =
    typeof state.answer.negative_prompt === "string" && state.answer.negative_prompt.trim().length > 0
      ? state.answer.negative_prompt.trim()
      : undefined
  const editedSeed =
    typeof state.answer.seed === "number" && Number.isInteger(state.answer.seed) && state.answer.seed >= 0
      ? state.answer.seed
      : undefined
  const editedCfg =
    typeof state.answer.cfg_scale === "number" && Number.isFinite(state.answer.cfg_scale) && state.answer.cfg_scale >= 0
      ? state.answer.cfg_scale
      : undefined
  const editedSteps =
    typeof state.answer.steps === "number" && Number.isInteger(state.answer.steps) && state.answer.steps > 0
      ? state.answer.steps
      : undefined
  const editedStrength =
    typeof state.answer.strength === "number" &&
    Number.isFinite(state.answer.strength) &&
    state.answer.strength >= 0 &&
    state.answer.strength <= 1
      ? state.answer.strength
      : input.strength

  return {
    model: chosen.model,
    variant: chosenVariant,
    prompt: editedPrompt,
    prompts: finalPrompts,
    width: parsedSize ? parsedSize.width : state.answer.size === undefined ? input.width : undefined,
    height: parsedSize ? parsedSize.height : state.answer.size === undefined ? input.height : undefined,
    seed: editedSeed,
    cfg_scale: editedCfg,
    steps: editedSteps,
    negative_prompt: editedNegative,
    strength: editedStrength,
    sampler_name: input.sampler_name,
    ...(chosen.ref !== `${input.model.providerID}/${input.model.id}`
      ? { note: ` User selected ${finalRef} instead of ${proposedRef}.` }
      : {}),
  }
})

/**
 * Mechanically prompts the user to choose which image/video model to use when:
 * - the latest user message asks to try/switch to another model/LLM without naming a specific model, OR
 * - the agent is switching to a different model than the previous media call in this session
 *   without the user explicitly naming that model.
 * Skipped in unattended mode or when fewer than 2 compatible models exist.
 */
const LAST_MODEL_KEY = {
  image: "imageLastModel",
  video: "videoLastModel",
} as const

export const confirmModelSelection = Effect.fn("MediaRemoteGate.confirmModelSelection")(function* (
  input: ConfirmModelInput,
  services: Pick<EnforceServices, "forms" | "providers" | "sessions">,
): Effect.fn.Return<EnforceResult, ToolFailure> {
  const pool = input.compatible ? input.available.filter(input.compatible) : [...input.available]
  const proposedRef = formatRef(input.model, input.variant)
  const recordLastModel = (chosenRef: string) =>
    Effect.gen(function* () {
      const session = yield* services.sessions
        .get(input.sessionID)
        .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.undefined))
      if (!session) return
      yield* services.sessions
        .setMetadata({
          sessionID: input.sessionID,
          metadata: {
            ...session.metadata,
            [LAST_MODEL_KEY[input.kind]]: chosenRef,
          },
        })
        .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.void))
    })

  if (pool.length < 2) {
    yield* recordLastModel(proposedRef)
    return { model: input.model, variant: input.variant }
  }

  const unattended = yield* Permission.Unattended
  if (unattended !== undefined) {
    yield* recordLastModel(proposedRef)
    return { model: input.model, variant: input.variant }
  }

  const session = yield* services.sessions
    .get(input.sessionID)
    .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.undefined))
  const lastModel = readLastModel(session?.metadata, input.kind)
  const latestUserText = yield* readLatestUserText(services.sessions, input.sessionID)
  if (!latestUserText) {
    yield* recordLastModel(proposedRef)
    return { model: input.model, variant: input.variant }
  }

  const explicitlyNamed = mentionsModel(latestUserText, input.model)
  const userAskedOther = requestsOtherModel(latestUserText)
  const agentSwitched = lastModel !== undefined && lastModel !== proposedRef

  if (explicitlyNamed || (!userAskedOther && !agentSwitched)) {
    yield* recordLastModel(proposedRef)
    return { model: input.model, variant: input.variant }
  }

  const tagged = yield* Effect.forEach(pool, (candidate) =>
    Effect.gen(function* () {
      const local = yield* isLocalProvider(services.providers, candidate.providerID)
      const ref = `${candidate.providerID}/${candidate.id}`
      const role = input.kind === "image" ? (MediaGate.isEditImageModel(candidate) ? ", edit" : ", create") : ""
      const isProposed = candidate.providerID === input.model.providerID && candidate.id === input.model.id
      return {
        local,
        isProposed,
        ref,
        model: candidate,
        label: `${ref} [${local ? "local" : "remote"}${role}]${isProposed ? " (sugerido)" : ""}`,
        description: candidate.name && candidate.name !== candidate.id ? candidate.name : ref,
      }
    }),
  )
  const ordered = [
    ...tagged.filter((item) => item.local),
    ...tagged.filter((item) => !item.local),
  ]

  const kindSingular = input.kind === "image" ? "imagen" : "video"
  const reasonLine = userAskedOther
    ? "Pediste probar con otro modelo; elige exactamente cuál quieres usar:"
    : `El agente intenta cambiar de modelo (${lastModel} → ${proposedRef}). Confirma cuál quieres usar:`

  const state = yield* services.forms
    .ask({
      sessionID: input.sessionID,
      title: `Seleccionar modelo de ${kindSingular}`,
      metadata: {
        kind: "question",
        gate: `select_${input.kind}_model`,
        [MediaGate.AUTO_APPROVE_ANSWER_KEY]: { model: proposedRef },
        tool: input.tool,
      },
      fields: [
        {
          key: "model",
          title: `Modelo de ${kindSingular}`,
          description: reasonLine,
          type: "string",
          required: true,
          custom: false,
          options: ordered.map((item) => ({
            value: item.ref,
            label: item.label,
            description: item.description,
          })),
        },
      ],
    })
    .pipe(Effect.orDie)

  if (state.status === "cancelled") {
    if (state.message !== undefined) return yield* new ToolFailure({ message: state.message })
    return yield* Effect.die(new QuestionTool.CancelledError())
  }

  const chosenRef = typeof state.answer.model === "string" ? state.answer.model : undefined
  const chosen = ordered.find((item) => item.ref === chosenRef)
  if (!chosen) {
    return yield* new ToolFailure({
      message: `Invalid model selection "${chosenRef ?? ""}".`,
    })
  }

  const chosenVariant = chosen.isProposed ? input.variant : undefined
  const finalRef = formatRef(chosen.model, chosenVariant)
  yield* recordLastModel(finalRef)
  return {
    model: chosen.model,
    variant: chosenVariant,
    ...(chosen.ref !== `${input.model.providerID}/${input.model.id}`
      ? { note: ` User selected ${finalRef} instead of ${proposedRef}.` }
      : {}),
  }
})

/** Formats available media models with local providers first and explicit `[local]`/`[remote]` + `[create]`/`[edit]` tags. */
export const formatAvailableModels = Effect.fn("MediaRemoteGate.formatAvailableModels")(function* (
  available: readonly Model.Info[],
  providers: Pick<Provider.Interface, "get">,
  kind: MediaGate.MediaKind,
) {
  const tagged = yield* Effect.forEach(available, (model) =>
    Effect.gen(function* () {
      const local = yield* isLocalProvider(providers, model.providerID)
      const ref = `${model.providerID}/${model.id}`
      const role = kind === "image" ? (MediaGate.isEditImageModel(model) ? ", edit" : ", create") : ""
      return { local, text: `${ref} [${local ? "local" : "remote"}${role}]` }
    }),
  )
  return [...tagged.filter((item) => item.local), ...tagged.filter((item) => !item.local)]
    .map((item) => item.text)
    .join(", ")
})

export interface EnforceResult {
  readonly model: Model.Info
  readonly variant?: Model.VariantID
  readonly note?: string
}

/** Reads `experimental.{image,video}_generate.remote_policy` from config entries; defaults to `"ask"`. */
export function configRemotePolicy(entries: readonly Entry[], kind: MediaGate.MediaKind): MediaGate.RemotePolicy {
  const key = kind === "image" ? "image_generate" : "video_generate"
  const value = entries.findLast(
    (entry): entry is Document => entry.type === "document" && entry.info.experimental?.[key] !== undefined,
  )?.info.experimental?.[key]
  return typeof value === "object" && value.remote_policy !== undefined ? value.remote_policy : "ask"
}

/** True when `providerID` (or its configured `baseURL`) points to a local inference host. */
export const isLocalProvider = Effect.fn("MediaRemoteGate.isLocalProvider")(function* (
  providers: Pick<Provider.Interface, "get">,
  providerID: Provider.ID,
) {
  if (MediaGate.isLocalMediaProvider(providerID)) return true
  const provider = yield* providers.get(providerID)
  const baseURL = typeof provider?.settings?.baseURL === "string" ? provider.settings.baseURL : undefined
  return MediaGate.isLocalMediaProvider(providerID, baseURL)
})

/**
 * Mechanical gate for remote image/video generation APIs.
 * - Local models always pass with zero friction.
 * - `local_only` (session or config) always forces local redirection (preserved even in YOLO mode).
 * - `ask` (default) redirects to local in unattended mode, or prompts via Form.Service interactively
 *   (carrying `autoApproveAnswer` so YOLO clients auto-approve `approve_remote_once`).
 */
export const enforce = Effect.fn("MediaRemoteGate.enforce")(function* (
  input: EnforceInput,
  services: EnforceServices,
): Effect.fn.Return<EnforceResult, ToolFailure> {
  if (yield* isLocalProvider(services.providers, input.model.providerID)) {
    return { model: input.model, variant: input.variant }
  }

  const remoteRef = formatRef(input.model, input.variant)

  const resolveEffectivePolicy = Effect.gen(function* () {
    const sessionPolicy = yield* resolveSessionPolicy(services.sessions, input.sessionID, input.kind)
    if (sessionPolicy === "local_only") return "local_only" as const
    if (sessionPolicy === "allow_remote") return "allow" as const
    return configRemotePolicy(yield* services.config.entries(), input.kind)
  })

  const findLocalCandidate = Effect.gen(function* () {
    const filter = input.compatibleLocal
    const prefer = input.preferLocal
    let fallback: Model.Info | undefined
    for (const candidate of input.available) {
      if (filter && !filter(candidate)) continue
      if (!(yield* isLocalProvider(services.providers, candidate.providerID))) continue
      if (!prefer || prefer(candidate)) return candidate
      fallback ??= candidate
    }
    return fallback
  })

  const redirectToLocal = (reason: string) =>
    Effect.gen(function* () {
      const local = yield* findLocalCandidate
      if (!local) {
        return yield* new ToolFailure({
          message: `Remote ${input.kind} generation (${remoteRef}) was blocked (${reason}), and no compatible local ${input.kind} model is available.`,
        })
      }
      const localRef = formatRef(local)
      return {
        model: local,
        variant: undefined,
        note: ` Remote ${input.kind} model ${remoteRef} blocked (${reason}); used local ${localRef}.`,
      } satisfies EnforceResult
    })

  const initialPolicy = yield* resolveEffectivePolicy
  if (initialPolicy === "allow") return { model: input.model, variant: input.variant }
  if (initialPolicy === "local_only") return yield* redirectToLocal("local-only policy")

  const unattended = yield* Permission.Unattended
  if (unattended !== undefined) return yield* redirectToLocal("unattended mode")

  // Serialize interactive prompts so parallel media tool calls in one step see any session/global
  // policy chosen on the first prompt without opening duplicate forms.
  return yield* gateLock.withPermit(
    Effect.gen(function* () {
      const currentPolicy = yield* resolveEffectivePolicy
      if (currentPolicy === "allow") return { model: input.model, variant: input.variant }
      if (currentPolicy === "local_only") return yield* redirectToLocal("local-only policy")

      const local = yield* findLocalCandidate
      const localRef = local ? formatRef(local) : undefined
      const kindLabel = input.kind === "image" ? "imágenes" : "videos"
      const kindSingular = input.kind === "image" ? "imagen" : "video"
      const preview = summarizePrompt(input.prompt)

      const options: Array<{ readonly value: MediaGate.Decision; readonly label: string; readonly description: string }> =
        []
      if (localRef) {
        options.push({
          value: "use_local_once",
          label: `Usar modelo local esta vez (${localRef})`,
          description: `Redirige esta generación a ${localRef} sin usar la API remota ${remoteRef}.`,
        })
      }
      options.push(
        {
          value: "local_only_session",
          label: "Usar solo opción local (esta sesión)",
          description: localRef
            ? `Bloquea APIs remotas de ${kindLabel} en esta sesión (y subagentes) y usa ${localRef}.`
            : `Bloquea APIs remotas de ${kindLabel} en esta sesión (y subagentes). No hay modelo local disponible ahora.`,
        },
        {
          value: "approve_remote_once",
          label: `Aprobar API remota esta vez (${remoteRef})`,
          description: "Permite únicamente esta invocación a la API remota.",
        },
        {
          value: "approve_remote_session",
          label: "Aprobar API remota en esta sesión",
          description: `Permite invocaciones remotas de ${kindLabel} durante el resto de esta sesión.`,
        },
      )

      const modeLine =
        input.kind === "image"
          ? input.operation === "edit"
            ? `Operación: **Edición de imagen existente** (${input.sourceImages?.join(", ") ?? "con imágenes de entrada"}).`
            : "Operación: **Creación de nueva imagen**."
          : "Operación: **Generación de video**."

      const details = [
        `El agente intenta generar un${input.kind === "image" ? "a" : ""} ${kindSingular} usando la API remota **${remoteRef}**.`,
        modeLine,
        localRef
          ? `Opción 100% local disponible: **${localRef}**.`
          : `No hay ningún modelo local compatible de ${kindLabel} disponible en este momento.`,
        `Prompt: "${preview}"`,
      ].join("\n")

      const state = yield* services.forms
        .ask({
          sessionID: input.sessionID,
          title: `Aprobación requerida: generación de ${kindSingular} remota`,
          metadata: {
            kind: "question",
            gate: `remote_${input.kind}_generation`,
            [MediaGate.AUTO_APPROVE_ANSWER_KEY]: { decision: "approve_remote_once" },
            tool: input.tool,
          },
          fields: [
            {
              key: "decision",
              title: `API remota de ${kindLabel}`,
              description: details,
              type: "string",
              required: true,
              custom: false,
              options,
            },
          ],
        })
        .pipe(Effect.orDie)

      if (state.status === "cancelled") {
        if (state.message !== undefined) return yield* new ToolFailure({ message: state.message })
        return yield* Effect.die(new QuestionTool.CancelledError())
      }

      const decision = state.answer.decision
      if (decision === "approve_remote_once") return { model: input.model, variant: input.variant }
      if (decision === "approve_remote_session") {
        yield* saveSessionPolicy(services.sessions, input.sessionID, input.kind, "allow_remote")
        return { model: input.model, variant: input.variant }
      }
      if (decision === "use_local_once") return yield* redirectToLocal("user chose local")
      if (decision === "local_only_session") {
        yield* saveSessionPolicy(services.sessions, input.sessionID, input.kind, "local_only")
        return yield* redirectToLocal("local-only session policy")
      }
      return yield* new ToolFailure({ message: `Unexpected remote ${input.kind} approval decision.` })
    }),
  )
})

function readLastModel(metadata: Record<string, unknown> | undefined, kind: MediaGate.MediaKind): string | undefined {
  const value = metadata?.[LAST_MODEL_KEY[kind]]
  return typeof value === "string" && value.length > 0 ? value : undefined
}

const readLatestUserText = Effect.fnUntraced(function* (
  sessions: EnforceServices["sessions"],
  sessionID: SessionSchema.ID,
) {
  if (!sessions.messages) return ""
  const list = yield* sessions
    .messages({ sessionID })
    .pipe(Effect.catch(() => Effect.succeed([] as SessionMessage.Info[])))
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i]
    if (msg.type !== "user") continue
    const text = msg.text.trim()
    if (text.length > 0) return text
  }
  return ""
})

const resolveSessionPolicy = Effect.fnUntraced(function* (
  sessions: Pick<Session.Interface, "get">,
  sessionID: SessionSchema.ID,
  kind: MediaGate.MediaKind,
) {
  const visited = new Set<string>()
  let current: SessionSchema.ID | undefined = sessionID
  while (current && !visited.has(current)) {
    visited.add(current)
    const session: SessionSchema.Info | undefined = yield* sessions
      .get(current)
      .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.undefined))
    if (!session) return undefined
    const policy = MediaGate.readSessionPolicy(session.metadata, kind)
    if (policy) return policy
    current = session.parentID
  }
  return undefined
})

const saveSessionPolicy = Effect.fnUntraced(function* (
  sessions: Pick<Session.Interface, "get" | "setMetadata">,
  sessionID: SessionSchema.ID,
  kind: MediaGate.MediaKind,
  policy: MediaGate.SessionPolicy,
) {
  const session = yield* sessions.get(sessionID).pipe(Effect.catchTag("Session.NotFoundError", () => Effect.undefined))
  if (!session) return
  yield* sessions
    .setMetadata({
      sessionID,
      metadata: {
        ...(session.metadata ?? {}),
        [MediaGate.SESSION_METADATA_KEY[kind]]: policy,
      },
    })
    .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.void))
})

function formatRef(model: Pick<Model.Info, "providerID" | "id">, variant?: Model.VariantID) {
  return `${model.providerID}/${model.id}${variant ? `#${variant}` : ""}`
}

function summarizePrompt(prompt: string) {
  const singleLine = prompt.replace(/\s+/g, " ").trim()
  return singleLine.length > 140 ? `${singleLine.slice(0, 139)}…` : singleLine
}

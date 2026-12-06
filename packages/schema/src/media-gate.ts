export * as MediaGate from "./media-gate.js"

import { Schema } from "effect"
import { isLocalModelProvider } from "./objectives.js"

export const RemotePolicy = Schema.Literals(["ask", "local_only", "allow"]).annotate({
  identifier: "MediaGate.RemotePolicy",
})
export type RemotePolicy = typeof RemotePolicy.Type

export const SessionPolicy = Schema.Literals(["local_only", "allow_remote"]).annotate({
  identifier: "MediaGate.SessionPolicy",
})
export type SessionPolicy = typeof SessionPolicy.Type

export const MediaKind = Schema.Literals(["image", "video"]).annotate({
  identifier: "MediaGate.MediaKind",
})
export type MediaKind = typeof MediaKind.Type

export const Decision = Schema.Literals([
  "use_local_once",
  "local_only_session",
  "local_only_always",
  "approve_remote_once",
  "approve_remote_session",
]).annotate({
  identifier: "MediaGate.Decision",
})
export type Decision = typeof Decision.Type

export const SESSION_METADATA_KEY = {
  image: "imageGenerationPolicy",
  video: "videoGenerationPolicy",
} as const satisfies Record<MediaKind, string>

export const AUTO_APPROVE_ANSWER_KEY = "autoApproveAnswer" as const

export type AutoApproveFormAnswer = Readonly<Record<string, string | number | boolean | ReadonlyArray<string>>>

/** Returns true when a media provider runs locally (llama.cpp, MLX, Ollama, LM Studio, or loopback URL). */
export function isLocalMediaProvider(providerID: string | undefined, baseURL?: string): boolean {
  return isLocalModelProvider(providerID, baseURL)
}

const EDIT_IMAGE_MODEL_PATTERN = /(?:^|[-_/\s])(edit|inpaint|img2img|i2i)(?:[-_/.\s]|$)/i

/** Returns true when an image model's ID or name identifies it as a dedicated image-editing model. */
export function isEditImageModel(model: { readonly id: string; readonly name?: string }): boolean {
  return EDIT_IMAGE_MODEL_PATTERN.test(model.id) || (model.name !== undefined && EDIT_IMAGE_MODEL_PATTERN.test(model.name))
}

/** Reads a session-scoped media policy override from `session.metadata`. */
export function readSessionPolicy(
  metadata: Readonly<Record<string, unknown>> | undefined,
  kind: MediaKind,
): SessionPolicy | undefined {
  const value = metadata?.[SESSION_METADATA_KEY[kind]]
  if (value === "local_only" || value === "allow_remote") return value
  return undefined
}

/**
 * Extracts a validated YOLO auto-approve form answer from `form.metadata.autoApproveAnswer`.
 * Only forms that explicitly opt in (such as the remote media generation gate) carry this field;
 * ordinary agent questions omit it and therefore remain interactive even in YOLO mode.
 */
export function readAutoApproveAnswer(
  metadata: Readonly<Record<string, unknown>> | undefined,
): AutoApproveFormAnswer | undefined {
  const raw = metadata?.[AUTO_APPROVE_ANSWER_KEY]
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined
  const entries = Object.entries(raw)
  if (entries.length === 0) return undefined
  const result: Record<string, string | number | boolean | ReadonlyArray<string>> = {}
  for (const [key, value] of entries) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      result[key] = value
      continue
    }
    if (Array.isArray(value) && value.every((item): item is string => typeof item === "string")) {
      result[key] = value
      continue
    }
    return undefined
  }
  return result
}

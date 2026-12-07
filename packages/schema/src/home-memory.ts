export * as HomeMemory from "./home-memory.js"

import { Schema } from "effect"
import { Rpc } from "./rpc.js"
import { optional } from "./schema.js"

export const HOME_MEMORY_DEFAULT_IDLE_MINUTES = 10
export const HOME_MEMORY_IDLE_QUIET_MS = HOME_MEMORY_DEFAULT_IDLE_MINUTES * 60 * 1000

export const HomeMemoryFileSchema = Schema.Struct({
  path: Schema.String,
  size: Schema.Number,
  modifiedAt: Schema.Number,
}).annotate({ identifier: "HomeMemory.File" })

export type HomeMemoryFile = typeof HomeMemoryFileSchema.Type

export const HomeMemoryStatusSchema = Schema.Struct({
  enabled: Schema.Boolean,
  directory: Schema.String,
  files: Schema.Array(HomeMemoryFileSchema),
  totalBytes: Schema.Number,
  promptPending: Schema.Boolean,
  recentConversations: Schema.Number,
  canRunManuallyToday: Schema.Boolean,
  idleMinutes: Schema.Number,
  idleRemainingMs: Schema.Number,
  lastRunAt: optional(Schema.Number),
  lastPromptedAt: optional(Schema.Number),
  lastSessionID: optional(Schema.String),
}).annotate({ identifier: "HomeMemory.Status" })

export type HomeMemoryStatus = typeof HomeMemoryStatusSchema.Type

export const HomeMemoryRunResultSchema = Schema.Struct({
  started: Schema.Boolean,
  sessionID: optional(Schema.String),
  reason: optional(Schema.String),
}).annotate({ identifier: "HomeMemory.RunResult" })

export type HomeMemoryRunResult = typeof HomeMemoryRunResultSchema.Type

const EmptyInput = Schema.toStandardSchemaV1(Schema.Struct({}))

export const HomeMemoryRpc = Rpc.define({
  id: "opencode.home-memory",
  methods: {
    status: {
      input: EmptyInput,
      output: Schema.toStandardSchemaV1(HomeMemoryStatusSchema),
    },
    read: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ path: Schema.String })),
      output: Schema.toStandardSchemaV1(
        Schema.Struct({
          path: Schema.String,
          content: Schema.String,
        }),
      ),
    },
    clear: {
      input: EmptyInput,
      output: Schema.toStandardSchemaV1(Schema.Struct({ deleted: Schema.Number })),
    },
    dismissPrompt: {
      input: EmptyInput,
      output: Schema.toStandardSchemaV1(Schema.Struct({ dismissedAt: Schema.Number })),
    },
    runNow: {
      input: EmptyInput,
      output: Schema.toStandardSchemaV1(HomeMemoryRunResultSchema),
    },
  },
  events: {},
})

export function formatHomeMemoryBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

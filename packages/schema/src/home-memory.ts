export * as HomeMemory from "./home-memory.js"

import { Schema } from "effect"
import { Rpc } from "./rpc.js"

export const HomeMemoryFileSchema = Schema.Struct({
  path: Schema.String,
  size: Schema.Number,
  modifiedAt: Schema.Number,
}).annotate({ identifier: "HomeMemory.File" })

export type HomeMemoryFile = typeof HomeMemoryFileSchema.Type

export const HomeMemoryStatusSchema = Schema.Struct({
  directory: Schema.String,
  files: Schema.Array(HomeMemoryFileSchema),
  totalBytes: Schema.Number,
}).annotate({ identifier: "HomeMemory.Status" })

export type HomeMemoryStatus = typeof HomeMemoryStatusSchema.Type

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
  },
  events: {},
})

export function formatHomeMemoryBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export * as ConfigSessionRetention from "./session-retention.js"

import { Schema } from "effect"
import { PositiveInt, optional } from "../schema.js"

/** Retention defaults shared by the automatic sweep and the TUI/Web settings surfaces. */
export const DEFAULTS = {
  enabled: true,
  max_age_days: 60,
  archived_only: false,
  check_interval_minutes: 1440,
} as const

export class Info extends Schema.Class<Info>("Config.SessionRetention")({
  enabled: Schema.Boolean.pipe(optional).annotate({
    description:
      "Whether automatic session retention is enabled. When enabled, old sessions are periodically deleted based on max_age_days. Defaults to true.",
  }),
  max_age_days: PositiveInt.pipe(optional).annotate({
    description:
      "Maximum age in days before a session is eligible for automatic deletion. Sessions older than this are deleted when retention is enabled. Defaults to 60 days.",
  }),
  archived_only: Schema.Boolean.pipe(optional).annotate({
    description:
      "Whether to only delete archived sessions during automatic retention. When false, both archived and non-archived sessions are eligible. Defaults to false.",
  }),
  check_interval_minutes: PositiveInt.pipe(optional).annotate({
    description:
      "How often to check for old sessions to delete, in minutes. Only applies when enabled is true. Defaults to 1440 minutes (24 hours).",
  }),
}) {}

export class Patch extends Schema.Class<Patch>("Config.SessionRetention.Patch")({
  enabled: Schema.NullOr(Schema.Boolean).pipe(optional),
  max_age_days: Schema.NullOr(PositiveInt).pipe(optional),
  archived_only: Schema.NullOr(Schema.Boolean).pipe(optional),
  check_interval_minutes: Schema.NullOr(PositiveInt).pipe(optional),
}) {}

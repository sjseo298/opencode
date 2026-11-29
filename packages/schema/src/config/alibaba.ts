export * as ConfigAlibaba from "./alibaba.js"

import { Schema } from "effect"
import { optional, PositiveInt } from "../schema.js"

export class Info extends Schema.Class<Info>("Config.Alibaba")({
  usage_poll_minutes: PositiveInt.pipe(optional).annotate({
    description: "Minutes between token-plan quota usage polls while the session is active (default: 10).",
  }),
  footer_indicator: Schema.Boolean.pipe(optional).annotate({
    description:
      "Whether the token-plan quota indicator appears in the footer next to the max context (default: true).",
  }),
}) {}

export const Patch = Schema.Struct({
  usage_poll_minutes: Schema.NullOr(PositiveInt).pipe(optional),
  footer_indicator: Schema.NullOr(Schema.Boolean).pipe(optional),
}).annotate({ identifier: "Config.Alibaba.Patch" })
export type Patch = typeof Patch.Type

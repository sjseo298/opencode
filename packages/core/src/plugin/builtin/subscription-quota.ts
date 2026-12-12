/**
 * Builtin plugin `opencode.subscription.quota`. It automatically persists per-session
 * subscription quota consumption into `session.metadata.subscriptionQuota` across the active
 * turn span: the `prompt` hook opens the span (`spanStart`) and `experimental.idle` closes it
 * (`spanEnd`), so inactive time between turns contributes exactly 0%.
 *
 * All span, anchor and reset math lives in the pure contract `SubscriptionQuota` in
 * `@opencode/schema/subscription-quota`; this plugin only wires events to it and never
 * duplicates that logic. Readings come from the existing `alibaba.usage.tokenPlan` and
 * `agy.usage` RPCs with `refresh: true`, each read isolated so a provider that is not
 * loaded yet, unauthenticated, or whose CLI is missing simply yields no reading and never
 * fails the hook or blocks the other provider. When no usable reading arrives nothing is written, so idle
 * sessions never bump their metadata.
 *
 * Only root sessions are tracked; a subagent session inherits its parent's turn and would
 * double-count. The capture runs fork-detached so a slow provider read never delays the user
 * turn, and its read-modify-write pair is serialized per session with a keyed mutex while
 * distinct sessions advance in parallel. Because `session.update` replaces the whole metadata
 * object, every pre-existing key (notably `alibabaQuota`, still owned by its own plugin) is
 * merged back into the written value.
 */
export * as SubscriptionQuotaPlugin from "./subscription-quota.js"

import { define } from "@opencode/plugin/effect/plugin"
import { AlibabaUsageRpc } from "@opencode/schema/alibaba-usage"
import { AgyUsageRpc } from "@opencode/schema/agy-usage"
import { CopilotUsageRpc } from "@opencode/schema/copilot-usage"
import { PersistentPty } from "@opencode/schema/persistent-pty"
import { Pty } from "@opencode/schema/pty"
import { Session } from "@opencode/schema/session"
import { SubscriptionQuota, SubscriptionQuotaRpc } from "@opencode/schema/subscription-quota"
import { Clock, Effect, Option, Stream } from "effect"
import { Bus } from "../../bus.js"
import { KeyedMutex } from "../../effect/keyed-mutex.js"

/** Totals an RPC read: an unregistered handler or a failed provider reads as `undefined`. */
function optionalRead<A, E>(call: Effect.Effect<A, E>) {
  return call.pipe(
    Effect.map((value) => Option.some(value)),
    Effect.catch(() => Effect.succeed(Option.none<A>())),
    Effect.map(Option.getOrUndefined),
  )
}

export const Plugin = define({
  id: "opencode.subscription.quota",
  effect: Effect.fn(function* (ctx) {
    const locks = KeyedMutex.makeUnsafe<Session.ID>()

    const readProviders = () =>
      Effect.all(
        [
          optionalRead(ctx.rpc(AlibabaUsageRpc).tokenPlan({ refresh: true })),
          optionalRead(ctx.rpc(AgyUsageRpc).usage({ refresh: true })),
          optionalRead(ctx.rpc(CopilotUsageRpc).usage({ refresh: true })),
        ],
        { concurrency: "unbounded" },
      )

    const captureTurn = Effect.fn("SubscriptionQuotaPlugin.captureTurn")(function* (
      sessionID: Session.ID,
      phase: SubscriptionQuota.CapturePhase,
      minIntervalMs?: number,
    ): Effect.fn.Return<SubscriptionQuota.RefreshResult> {
      const session = Option.getOrUndefined(yield* ctx.session.get({ sessionID }).pipe(Effect.option))
      if (!session || session.parentID) {
        if (phase !== "refresh") return {}
        const [alibaba, agy, copilot] = yield* readProviders()
        return {
          ...(alibaba ? { alibaba } : {}),
          ...(agy ? { agy } : {}),
          ...(copilot ? { copilot } : {}),
        }
      }

      const existing = SubscriptionQuota.normalize(session.metadata?.subscriptionQuota)
      const hasAgyBaseline = existing?.agy !== undefined && Object.keys(existing.agy).length > 0
      if (minIntervalMs !== undefined && hasAgyBaseline) {
        const now = yield* Clock.currentTimeMillis
        if (now - existing.updatedAt < minIntervalMs) {
          return { quota: existing }
        }
      }

      const [alibaba, agy, copilot] = yield* readProviders()
      const next = SubscriptionQuota.capture({
        existing,
        phase,
        ...(alibaba ? { alibaba } : {}),
        ...(agy ? { agy } : {}),
        ...(copilot ? { copilot } : {}),
      })

      if (next) {
        yield* ctx.session
          .update({
            sessionID,
            metadata: {
              ...(session.metadata ?? {}),
              [SubscriptionQuota.METADATA_KEY]: next,
            },
          })
          .pipe(Effect.ignore)
      }

      const quota = next ?? existing
      return {
        ...(alibaba ? { alibaba } : {}),
        ...(agy ? { agy } : {}),
        ...(copilot ? { copilot } : {}),
        ...(quota ? { quota } : {}),
      }
    })

    const queueTurn = (sessionID: Session.ID, phase: SubscriptionQuota.CapturePhase): Effect.Effect<void> =>
      Effect.forkDetach(
        locks
          .withLock(sessionID)(captureTurn(sessionID, phase))
          .pipe(Effect.catchCause(() => Effect.void), Effect.asVoid),
      ).pipe(Effect.asVoid)

    const agyTerminals = new Map<Pty.ID, Session.ID>()
    const bus = Option.getOrUndefined(yield* Effect.serviceOption(Bus.Service))
    if (bus) {
      yield* bus
        .subscribe([PersistentPty.Added, PersistentPty.Updated, PersistentPty.Removed])
        .pipe(
          Stream.runForEach((event) => {
            if (event.type === PersistentPty.Added.type) {
              const terminal = event.data.terminal
              if (!PersistentPty.isAgyTerminalTitle(terminal) && !PersistentPty.isActiveAgyTerminal(terminal)) {
                return Effect.void
              }
              agyTerminals.set(terminal.id, event.data.sessionID)
              return queueTurn(event.data.sessionID, "refresh")
            }
            if (event.type === PersistentPty.Updated.type) {
              const terminal = event.data.terminal
              if (agyTerminals.has(terminal.id)) return Effect.void
              if (!PersistentPty.isAgyTerminalTitle(terminal) && !PersistentPty.isActiveAgyTerminal(terminal)) {
                return Effect.void
              }
              agyTerminals.set(terminal.id, event.data.sessionID)
              return queueTurn(event.data.sessionID, "refresh")
            }
            if (event.type === PersistentPty.Removed.type) {
              if (!agyTerminals.delete(event.data.ptyID)) return Effect.void
              return queueTurn(event.data.sessionID, "refresh")
            }
            return Effect.void
          }),
          Effect.forkScoped({ startImmediately: true }),
        )
    }

    yield* ctx.rpc
      .register(SubscriptionQuotaRpc, {
        refresh: (input) => {
          const sessionID = Session.ID.make(input.sessionID)
          return locks.withLock(sessionID)(captureTurn(sessionID, "refresh", input.minIntervalMs))
        },
      })
      .pipe(Effect.orDie)

    yield* ctx.session.hook("prompt", (event) => queueTurn(event.sessionID, "spanStart"))
    yield* ctx.session.hook("experimental.idle", (event) => queueTurn(event.sessionID, "spanEnd"))
  }),
})

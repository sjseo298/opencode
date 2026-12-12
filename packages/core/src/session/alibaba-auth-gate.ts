export * as AlibabaAuthGate from "./alibaba-auth-gate.js"

import { AlibabaUsage, AlibabaUsageRpc } from "@opencode/schema/alibaba-usage"
import { Effect } from "effect"
import type { Config } from "../config.js"
import type { Form } from "../form.js"
import { Permission } from "../permission.js"
import type { Rpc } from "../rpc.js"
import { StepFailedError } from "./error.js"
import type { SessionSchema } from "./schema.js"

const BASELINE_THROTTLE_MS = 60_000

const AUTH_REQUIRED_REASON =
  "Se requiere iniciar sesión en Alibaba Cloud antes de ejecutar este modelo para contabilizar exactamente el porcentaje consumido del plan en esta sesión."

export interface EnforceServices {
  readonly config: Pick<Config.Interface, "entries">
  readonly forms: Pick<Form.Interface, "ask">
  readonly rpc: Pick<Rpc.Interface, "client">
}

export interface EnforceInput {
  readonly session: Pick<SessionSchema.Info, "id" | "parentID" | "metadata">
  readonly model: { readonly providerID: string; readonly id: string }
}

/**
 * Mechanical Core-level gate executed before every primary LLM step.
 * Prevents unauthenticated calls to Alibaba Token Plan models when
 * `objectives.require_alibaba_auth_for_quota` is enabled (default: `true`),
 * suspends interactively via `Form.Service` so TUI/Web open the OAuth login
 * window immediately, verifies login on resume, and captures the initial
 * `session.metadata.alibabaQuota` baseline before any tokens are consumed.
 */
export const enforce = Effect.fn("AlibabaAuthGate.enforce")(function* (
  services: EnforceServices,
  input: EnforceInput,
): Effect.fn.Return<void, StepFailedError> {
  if (!AlibabaUsage.isAlibabaTokenPlanProvider(input.model.providerID)) return

  const docs = yield* services.config.entries()
  if (!AlibabaUsage.readObjectivesAlibabaAuthRequired(docs)) return

  const usageRpc = services.rpc.client(AlibabaUsageRpc)
  const check = yield* usageRpc.tokenPlan({ refresh: false }).pipe(
    Effect.catch((error) => {
      if ("type" in error && (error.type === "rpc.unavailable" || error.type === "rpc.method_not_found")) {
        return Effect.succeed(undefined)
      }
      return Effect.succeed<AlibabaUsage.TokenPlan>({
        ok: false,
        hasQuotaData: false,
        usedPercent: 0,
        remainingPercent: 100,
        checkedAt: Date.now(),
        error: error.message,
      })
    }),
  )

  // Plugin not registered in this host (e.g. minimal unit-test harnesses).
  if (!check) return

  const rootSessionID = input.session.parentID ?? input.session.id

  if (check.ok && !check.needsAuth) {
    if (!input.session.parentID && !AlibabaUsage.normalizeSessionQuota(input.session.metadata?.alibabaQuota)) {
      yield* usageRpc
        .sessionQuota({ sessionID: rootSessionID, refresh: false, minIntervalMs: BASELINE_THROTTLE_MS })
        .pipe(Effect.ignore)
    }
    return
  }

  // Transient gateway error while a console token already exists: do not force a login loop.
  if (!check.needsAuth) return

  const unattended = yield* Permission.Unattended
  if (unattended !== undefined) {
    return yield* new StepFailedError({
      error: {
        type: "unknown",
        message:
          "Alibaba Cloud OAuth login is required to track session quota before using Alibaba models. Run /alibabaLogin or connect in /alibabaUsage.",
      },
    })
  }

  const formResult = yield* services.forms
    .ask({
      sessionID: rootSessionID,
      title: "Conexión OAuth de Alibaba requerida",
      fields: [
        {
          key: AlibabaUsage.ALIBABA_AUTH_GATE_ANSWER_FIELD,
          type: "boolean",
          title: "Autenticado en Alibaba Cloud",
          description: AUTH_REQUIRED_REASON,
          required: true,
        },
      ],
      metadata: AlibabaUsage.buildAlibabaAuthGateFormMetadata({
        providerID: input.model.providerID,
        modelID: input.model.id,
        reason: AUTH_REQUIRED_REASON,
      }),
    })
    .pipe(
      Effect.catch(() =>
        Effect.succeed({
          status: "cancelled" as const,
          message: "No se pudo abrir la solicitud de autenticación de Alibaba Cloud.",
        }),
      ),
    )

  if (
    formResult.status !== "answered" ||
    formResult.answer[AlibabaUsage.ALIBABA_AUTH_GATE_ANSWER_FIELD] !== true
  ) {
    return yield* new StepFailedError({
      error: {
        type: "aborted",
        message:
          "Ejecución cancelada: se requiere iniciar sesión en Alibaba Cloud para contabilizar el porcentaje de consumo del plan.",
      },
    })
  }

  const verified = yield* usageRpc.tokenPlan({ refresh: true }).pipe(
    Effect.catch(() =>
      Effect.succeed<AlibabaUsage.TokenPlan>({
        ok: false,
        hasQuotaData: false,
        needsAuth: true,
        usedPercent: 0,
        remainingPercent: 100,
        checkedAt: Date.now(),
        error: "Failed to verify Alibaba Cloud OAuth session.",
      }),
    ),
  )

  if (!verified.ok || verified.needsAuth) {
    return yield* new StepFailedError({
      error: {
        type: "unknown",
        message:
          "No se pudo verificar la sesión OAuth de Alibaba Cloud tras el inicio de sesión. Intenta nuevamente con /alibabaLogin.",
      },
    })
  }

  // Capture the session baseline synchronously before the first Alibaba LLM request consumes quota.
  yield* usageRpc.sessionQuota({ sessionID: rootSessionID, refresh: true }).pipe(Effect.ignore)
})

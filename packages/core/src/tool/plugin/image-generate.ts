export * as ImageGenerateTool from "./image-generate.js"

import path from "path"
import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { Document, Entry } from "@opencode/schema/config"
import { Identifier } from "@opencode/schema/identifier"
import { MediaGate } from "@opencode/schema/media-gate"
import { Duration, Effect, Fiber, Option, Schedule, Schema, Scope, Stream } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { toolFailure } from "../runtime.js"
import { MediaRemoteGate } from "../media-remote-gate.js"
import { Config } from "../../config.js"
import { ConfigEntryObserver } from "../../config/plugin/entry-observer.js"
import { Environment } from "../../environment/index.js"
import { FileAccess } from "../../file-access.js"
import { Form } from "../../form.js"
import { Flag } from "../../flag.js"
import { Generate } from "../../generate.js"
import { Job } from "../../job.js"
import { Location } from "../../location.js"
import { Mime } from "../../mime.js"
import { Model } from "../../model.js"
import { Provider } from "../../provider.js"
import { Permission } from "../../permission.js"
import { ProviderRefresh } from "../../plugin/provider/refresh.js"
import { Session } from "../../session.js"
import { SessionExecution } from "../../session/execution.js"
import { BackgroundResult } from "../../session/background-result.js"
import { SessionMessage } from "../../session/message.js"
import { SessionSchema } from "../../session/schema.js"
import { collectBoundedResponseBody } from "../http-body.js"
import { startedHint } from "../wait-guidance.js"

export const name = "generate_image"
export const MAX_INPUT_BYTES = 20 * 1024 * 1024
export const DEFAULT_MAX_BATCH_PROMPTS = 8
export const DEFAULT_TIMEOUT_PER_IMAGE_MINUTES = 5
const DOWNLOAD_TIMEOUT = Duration.seconds(30)

/** The completion notice for a background image job, tagged with its job ID like `<background-result kind="shell" id=…>` notices. */
export function notice(input: { id: string; state: string; body: string }) {
  return BackgroundResult.render(`kind="image" id="${input.id}" state="${input.state}"`, input.body)
}
const INPUT_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"]
const EXTENSIONS: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
  "image/avif": ".avif",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "image/bmp": ".bmp",
  "image/tiff": ".tiff",
}

export const description = [
  "Generates a new image, or edits existing ones.",
  "Contract — Create vs. Edit:",
  "- Create a new image: OMIT `images` (routes to /images/generations) and choose a generation model.",
  "- Edit an existing image (or use style/subject references): PASS `images` with 1-8 local file paths or http(s) URLs (routes to /images/edits) and choose an edit-capable/edit model (e.g. an `*-edit*` model on llamacpp).",
  "You MUST always pass `model` explicitly (`providerID/modelID` or `providerID/modelID#variant`) so you consciously know which local or remote AI model you are invoking. Look up available models first with the models tool using type: \"image\".",
  "Only call this when the user asks you to create or edit an image. If you think an image would help but the user didn't ask for one, ask them first instead of generating it.",
  "For a single image, pass `prompt`. For several distinct images (creation or multiple edits of the same input image), pass `prompts` (an array of prompts, up to the configured batch limit, default 8) in ONE call instead of calling the tool repeatedly — on local providers (llamacpp) this keeps sd-server loaded across the entire batch without unloading/reloading the chat model between images, and lets the user review all prompts in a single form.",
  "Set width and height together (e.g. both 512 or 768) when the user asks for an exact image size; OpenAI-compatible providers such as llamacpp honor it. Omitting both defaults to 1024x1024, which takes ~5-6 minutes on local SD — prefer 512x512 or 768x768 for faster local iterations unless the user asks for high resolution.",
  "Variation controls (diffusion equivalents of temperature): omit `seed` for a fresh random variation each call, or pass a specific `seed` to reproduce/vary deterministically; adjust `cfg_scale` (lower = more creative/varied, higher = stricter prompt adherence), `steps`, `negative_prompt`, `sampler_name`, and `strength` (0.0-1.0 for edits).",
  "It runs in the background: the call starts a job and returns right away, and you are notified automatically when the image is saved, with its path. Never poll, sleep, or check for the file while you wait.",
  "Local image providers (such as llamacpp) run on your own hardware and share GPU memory with the active chat model: generation is queued and will NOT start until you finish your current turn and hand back control (the session goes idle), so end your response promptly after calling this tool. They are also far slower than cloud, and the time grows sharply with image size: a large image (e.g. 2752x1536) can take tens of minutes. Prefer modest sizes (around 1024x1024 or smaller) unless the user explicitly wants large, and tell the user a local job may take a while. If the user later asks for a status update on a running local job, you can check its progress and ETA with experimental_image_progress — do not call it right after starting the job.",
  "Don't repeat a request unless the user asks.",
].join("\n")

export const Input = Schema.Struct({
  prompt: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))).annotate({
    description:
      "What to create, or for edits, what to change (for a single image). Omit when passing `prompts` for a multi-prompt batch. Be specific about subject, style, composition and any text that should appear in the image.",
  }),
  prompts: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
  ).annotate({
    description:
      "Multiple distinct prompts to generate or edit in a single batch call (default max 8, configurable in settings). Preferred over multiple separate tool calls, especially on local providers (llamacpp) so the image model stays loaded across all prompts.",
  }),
  images: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
  ).annotate({
    description:
      "Omit to create a new image. Pass 1-8 local file paths (relative to the session directory or absolute) or http(s) URLs to edit an existing image or guide style/subject.",
  }),
  model: Schema.String.check(Schema.isMinLength(1)).annotate({
    description:
      'REQUIRED. Exact image model to use as "providerID/modelID" or "providerID/modelID#variant". Never guess: look it up with the models tool using type: "image". Prefer local providers (e.g. llamacpp) unless remote is requested, and choose an edit model when passing `images` vs. a creation model when generating a new image.',
  }),
  path: Schema.optionalKey(Schema.String).annotate({
    description:
      "Where to save the image, relative to the session repository or absolute. The extension is replaced with the image's real format, and an existing file is overwritten. Defaults to OPENCODE_MEDIA_DIR (if set), otherwise the machine's Downloads folder (XDG_DOWNLOAD_DIR or ~/Downloads), or the current repository directory.",
  }),
  width: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description:
      "Exact width in pixels, set together with height (e.g. both 512 for a 512x512 image). Honored by OpenAI-compatible providers such as llamacpp; omit both to use the model's default size.",
  }),
  height: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description:
      "Exact height in pixels, set together with width. Local providers get much slower as pixels grow; prefer modest sizes unless the user explicitly wants large.",
  }),
  seed: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description:
      "Random seed for reproducible or distinct variations. Omit for a fresh random variation each generation; pass a different integer to change composition, or reuse a seed to iterate on the same layout.",
  }),
  cfg_scale: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description:
      "Guidance / creativity scale (diffusion equivalent of temperature). Lower values produce freer, more varied results; higher values follow the prompt more strictly.",
  }),
  steps: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description: "Number of denoising steps (optional; omit to use the model's default).",
  }),
  negative_prompt: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))).annotate({
    description: "Elements, styles, or artifacts to avoid in the generated image.",
  }),
  strength: Schema.optionalKey(
    Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1)),
  ).annotate({
    description:
      "Denoising strength (0.0 to 1.0) when editing an existing image with `images`. Lower preserves more of the source image; higher allows larger variations.",
  }),
  sampler_name: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))).annotate({
    description: 'Optional sampler name for local diffusion backends (e.g. "euler", "dpm++2m").',
  }),
})

export const Output = Schema.String

export const Plugin = {
  id: "opencode.tool.image-generate",
  effect: Effect.fn("ImageGenerateTool.Plugin")(function* (ctx: Context) {
    const access = yield* FileAccess.Service
    const environment = yield* Environment.Service
    const generate = yield* Generate.Service
    const http = yield* HttpClient.HttpClient
    const config = yield* Config.Service
    const forms = yield* Form.Service
    const jobs = yield* Job.Service
    const location = yield* Location.Service
    const flags = yield* Flag.Service
    const scope = yield* Scope.Scope
    const sessions = yield* Session.Service
    const execution = yield* Effect.serviceOption(SessionExecution.Service)
    const models = yield* Model.Service
    const providers = yield* Provider.Service
    const permission = yield* Permission.Service

    const resolveModel = Effect.fn("ImageGenerateTool.resolveModel")(function* (
      input: string | undefined,
      sessionID: SessionSchema.ID,
      images: boolean,
    ) {
      // Demand-mode local providers (e.g. llamacpp) discover now, so a proxy started after this server is visible.
      yield* ProviderRefresh.refreshDemand()
      const available = yield* models.available(["image"])
      if (!input) {
        // A configured default is a preference: when it can't serve this call, pick automatically and say so.
        const configured = configuredModel(yield* config.entries())
        const preferred = configured
          ? available.find((model) => model.providerID === configured.providerID && model.id === configured.model)
          : undefined
        const variantMissing =
          configured?.variant !== undefined &&
          preferred !== undefined &&
          !preferred.variants.some((variant) => variant.id === configured.variant)
        if (preferred && !variantMissing && (!images || acceptsImages(preferred)))
          return { model: preferred, variant: configured?.variant, available }
        const providerID = (yield* ctx.session.get({ sessionID })).model?.providerID
        const model = defaultModel(available, { providerID, images })
        if (!model)
          return yield* new ToolFailure({
            message: images
              ? "None of the available image models accept input images."
              : "No image model is available.",
          })
        if (!configured) return { model, available }
        const ref = `${configured.providerID}/${configured.model}${configured.variant ? `#${configured.variant}` : ""}`
        const reason = !preferred
          ? "isn't available"
          : variantMissing
            ? `has no variant "${configured.variant}"`
            : "doesn't accept input images"
        return { model, available, note: ` ${ref} ${reason}; used ${model.providerID}/${model.id}.` }
      }
      const formatPool = (pool: readonly Model.Info[]) =>
        MediaRemoteGate.formatAvailableModels(pool.slice(0, 10), providers, "image").pipe(
          Effect.map((listed) => {
            const more = pool.length - Math.min(pool.length, 10)
            return listed
              ? ` Available (prefer local): ${listed}${more > 0 ? ` (+${more} more; use the models tool with type: "image")` : ""}.`
              : ' Use the models tool with type: "image" to see what is available.'
          }),
        )

      const ref = yield* Effect.try({
        try: () => Model.Ref.parse(input),
        catch: () => undefined,
      }).pipe(
        Effect.catch(() => Effect.succeed(undefined)),
        Effect.flatMap((parsed) =>
          parsed
            ? Effect.succeed(parsed)
            : formatPool(images ? available.filter(acceptsImages) : available).pipe(
                Effect.flatMap(
                  (hint) =>
                    new ToolFailure({
                      message: `Invalid model "${input}". Use "providerID/modelID" or "providerID/modelID#variant".${hint}`,
                    }),
                ),
              ),
        ),
      )
      const model = available.find((model) => model.providerID === ref.providerID && model.id === ref.id)
      if (model === undefined) {
        const candidates = images ? available.filter(acceptsImages) : available
        const hint = yield* formatPool(candidates.length > 0 ? candidates : available)
        return yield* new ToolFailure({
          message: `Model "${ref.providerID}/${ref.id}" is not an available image model.${hint}`,
        })
      }
      if (ref.variant !== undefined && !model.variants.some((variant) => variant.id === ref.variant))
        return yield* new ToolFailure({
          message:
            model.variants.length === 0
              ? `Model "${ref.providerID}/${ref.id}" has no variants. Omit the variant.`
              : `Variant "${ref.variant}" is not available for "${ref.providerID}/${ref.id}". Available: ${model.variants.map((variant) => variant.id).join(", ")}.`,
        })
      if (images && !acceptsImages(model)) {
        const capable = available.filter(acceptsImages).slice(0, 3)
        return yield* new ToolFailure({
          message:
            capable.length === 0
              ? `Model "${ref.providerID}/${ref.id}" does not accept input images, and no available image model does.`
              : `Model "${ref.providerID}/${ref.id}" does not accept input images. Image models that do: ${capable.map((model) => `${model.providerID}/${model.id}`).join(", ")}.`,
        })
      }
      if (images && !MediaGate.isEditImageModel(model) && (yield* MediaRemoteGate.isLocalProvider(providers, model.providerID))) {
        const editModels = available.filter(
          (candidate) =>
            candidate.providerID === model.providerID && acceptsImages(candidate) && MediaGate.isEditImageModel(candidate),
        )
        if (editModels.length > 0) {
          return yield* new ToolFailure({
            message: `Model "${ref.providerID}/${ref.id}" is a creation model, not an image-editing model. For editing existing images on ${model.providerID}, use: ${editModels.map((item) => `${item.providerID}/${item.id}`).join(", ")}.`,
          })
        }
      }
      return { model, variant: ref.variant, available }
    })

    const readImage = Effect.fn("ImageGenerateTool.readImage")(function* (
      source: string,
      context: FileAccess.Invocation,
    ) {
      const loaded = /^https?:\/\//i.test(source)
        ? yield* Effect.gen(function* () {
            // Downloads follow the same rule as the webfetch tool, so denying web access also covers image URLs.
            yield* permission.assert({
              action: "webfetch",
              resources: [source],
              save: Permission.site(source),
              metadata: { url: source },
              ...Permission.invocation(context),
            })
            const bytes = yield* Effect.gen(function* () {
              const response = yield* http
                .execute(HttpClientRequest.get(source))
                .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk))
              return yield* collectBoundedResponseBody(
                response,
                MAX_INPUT_BYTES,
                () => new ToolFailure({ message: `${source} is larger than 20 MiB.` }),
              )
            }).pipe(
              Effect.timeoutOrElse({
                duration: DOWNLOAD_TIMEOUT,
                orElse: () => Effect.fail(new ToolFailure({ message: `Timed out downloading ${source}.` })),
              }),
              Effect.mapError(toolFailure(`Unable to download ${source}`)),
            )
            return { bytes, name: path.basename(source) }
          })
        : yield* Effect.gen(function* () {
            const target = yield* access.authorizeRead(source, context)
            const info = yield* target.environment.files
              .stat(target.absolute)
              .pipe(
                Effect.catchTag(
                  "Environment.NotFound",
                  () => new ToolFailure({ message: `File not found: ${source}` }),
                ),
              )
            if (info.size > MAX_INPUT_BYTES)
              return yield* new ToolFailure({ message: `${source} is larger than 20 MiB.` })
            return {
              bytes: (yield* target.environment.files.read(target.absolute)).bytes,
              name: target.environment.path.basename(target.absolute),
            }
          })
      const mime = Mime.detectMedia(loaded.bytes)
      if (!mime || !INPUT_TYPES.includes(mime))
        return yield* new ToolFailure({ message: `${source} is not a PNG, JPEG, WebP or GIF image.` })
      return { data: Buffer.from(loaded.bytes).toString("base64"), mime, name: loaded.name }
    })

    const notifyWhenDone = Effect.fn("ImageGenerateTool.notifyWhenDone")(
      function* (input: { sessionID: SessionSchema.ID; id: string; notificationID: SessionMessage.ID; file: string }) {
        const info = (yield* jobs.wait({ id: input.id })).info
        if (!info || info.status === "running") return
        // `wait` already returned this result inline, so its notice is skipped rather than sent again.
        if (!(yield* jobs.deliver(input.id))) {
          yield* jobs.completeBackground(input.notificationID)
          return
        }
        yield* sessions.synthetic({
          id: input.notificationID,
          sessionID: input.sessionID,
          description: "Image generation",
          text: notice({
            id: input.id,
            state: info.status,
            body:
              info.status === "completed"
                ? (info.output ?? "")
                : info.status === "error"
                  ? (info.error ?? `Image request failed for ${input.file}.`)
                  : `Image request for ${input.file} was cancelled.`,
          }),
          metadata: { source: name, jobID: input.id, state: info.status, path: input.file },
        })
        yield* jobs.completeBackground(input.notificationID)
      },
      Effect.forkIn(scope, { startImmediately: true }),
    )

    // On by default. `experimental.image_generate: false` is still honored for configs from when the tool was opt-in;
    // permissions are the supported way to turn it off. Internal plugins are not re-run on config changes, so reload the
    // tool transform instead.
    const loaded = yield* ConfigEntryObserver.observe(config, ctx.event, ctx.tool.reload(), imageGenerate)

    // Registered only while an image model is available, re-evaluated whenever the catalog changes.
    // Subscribing before the first read keeps a change in between from being missed.
    const wanted = models.available(["image"]).pipe(Effect.map((available) => available.length > 0))
    let enabled = false
    const refresh = wanted.pipe(
      Effect.flatMap((next) => {
        if (next === enabled) return Effect.void
        enabled = next
        return ctx.tool.reload()
      }),
    )
    yield* ctx.event.subscribe({ types: ["model.updated"] }).pipe(
      Stream.runForEach(() => refresh),
      Effect.forkScoped({ startImmediately: true }),
    )
    enabled = yield* wanted

    yield* ctx.tool
      .transform((editor) => {
        if (!enabled || imageGenerate(loaded.entries) === false) return
        editor.add({
          name,
          options: { codemode: false },
          description,
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              if ((input.width === undefined) !== (input.height === undefined))
                return yield* new ToolFailure({ message: "Set width and height together (e.g. both 512 for 512x512)." })
              const entries = yield* config.entries()
              const maxBatchPrompts = configuredMaxBatchPrompts(entries)
              const timeoutPerImageMinutes = configuredTimeoutPerImageMinutes(entries)
              const requestedPrompts = input.prompts
                ? input.prompts.map((item) => item.trim()).filter((item) => item.length > 0)
                : input.prompt?.trim()
                  ? [input.prompt.trim()]
                  : []
              if (requestedPrompts.length === 0)
                return yield* new ToolFailure({
                  message: "Provide either `prompt` (single image) or `prompts` (array of prompts for batch generation/editing).",
                })
              if (requestedPrompts.length > maxBatchPrompts)
                return yield* new ToolFailure({
                  message: `Too many prompts (${requestedPrompts.length}); maximum allowed is ${maxBatchPrompts} (configurable via experimental.image_generate.max_batch_prompts).`,
                })
              const isEdit = input.images !== undefined
              const resolved = yield* resolveModel(input.model, context.sessionID, isEdit)
              const reviewed = yield* MediaRemoteGate.reviewImageGeneration(
                {
                  model: resolved.model,
                  variant: resolved.variant,
                  available: resolved.available,
                  compatible: (candidate) => !isEdit || acceptsImages(candidate),
                  operation: isEdit ? "edit" : "create",
                  prompt: requestedPrompts[0],
                  prompts: requestedPrompts,
                  width: input.width,
                  height: input.height,
                  seed: input.seed,
                  cfg_scale: input.cfg_scale,
                  steps: input.steps,
                  negative_prompt: input.negative_prompt,
                  strength: input.strength,
                  sampler_name: input.sampler_name,
                  sessionID: context.sessionID,
                  tool: { messageID: context.messageID, id: context.id },
                },
                { forms, providers, sessions },
              )
              const effectivePrompts = reviewed.prompts
              if (effectivePrompts.length > maxBatchPrompts)
                return yield* new ToolFailure({
                  message: `Too many prompts (${effectivePrompts.length}); maximum allowed is ${maxBatchPrompts} (configurable via experimental.image_generate.max_batch_prompts).`,
                })
              const effectivePrompt = reviewed.prompt
              const isBatch = effectivePrompts.length > 1
              const gated = yield* MediaRemoteGate.enforce(
                {
                  kind: "image",
                  model: reviewed.model,
                  variant: reviewed.variant,
                  available: resolved.available,
                  compatibleLocal: (candidate) => !isEdit || acceptsImages(candidate),
                  preferLocal: (candidate) =>
                    isEdit ? MediaGate.isEditImageModel(candidate) : !MediaGate.isEditImageModel(candidate),
                  operation: isEdit ? "edit" : "create",
                  sourceImages: input.images,
                  prompt: isBatch ? `[${effectivePrompts.length} images] ${effectivePrompt}` : effectivePrompt,
                  sessionID: context.sessionID,
                  tool: { messageID: context.messageID, id: context.id },
                },
                { config, forms, providers, sessions },
              )
              const model = gated.model
              const variant = gated.variant
              const note = `${resolved.note ?? ""}${reviewed.note ?? ""}${gated.note ?? ""}`
              const ref = `${model.providerID}/${model.id}${variant ? `#${variant}` : ""}`
              const id = `image_${Identifier.create(false)}`
              const notificationID = SessionMessage.ID.create()
              const target = input.path ? yield* access.resolve({ path: input.path, kind: "file" }) : undefined
              const defaultDir = MediaRemoteGate.defaultMediaOutputDir(location.directory)
              // The extension the image is saved with follows its real format, whatever the requested path ends in.
              const stem = target
                ? target.absolute.slice(
                    0,
                    target.absolute.length - target.environment.path.extname(target.absolute).length,
                  )
                : path.join(defaultDir, MediaRemoteGate.defaultMediaFilename(effectivePrompt, id))
              const base = target ? FileAccess.parent(target) : undefined
              const stemProbe =
                target && base ? yield* access.resolve({ path: `${stem}.png`, base, kind: "file" }) : undefined
              const files = target?.environment.files ?? environment.files

              yield* permission.assert({
                action: name,
                resources: [ref],
                save: ["*"],
                metadata: {
                  ...input,
                  prompt: effectivePrompt,
                  ...(isBatch ? { prompts: effectivePrompts } : {}),
                  model: ref,
                },
                ...Permission.invocation(context),
              })
              if (target && stemProbe) {
                yield* access.authorizeExternal([target, stemProbe], context)
                yield* permission.assert({
                  action: "edit",
                  resources: [target.resource],
                  save: [FileAccess.always(target)],
                  ...Permission.invocation(context),
                })
              }
              const images = input.images
                ? yield* Effect.forEach(input.images, (image) => readImage(image, context))
                : undefined

              const jobTitle = isBatch ? `[${effectivePrompts.length} images] ${effectivePrompt}` : effectivePrompt
              const batchTimeoutMinutes = effectivePrompts.length * timeoutPerImageMinutes + 2
              const generateTimeout = Duration.minutes(batchTimeoutMinutes)

              // Cancelling or timing out a local job must also stop the proxy's backend, or it keeps computing orphaned.
              const cancelLocalBackend = Effect.gen(function* () {
                if (model.providerID !== "llamacpp") return
                const provider = yield* providers.get(Provider.ID.make("llamacpp"))
                const baseURL = typeof provider?.settings?.baseURL === "string" ? provider.settings.baseURL : undefined
                if (!baseURL) return
                yield* http.execute(HttpClientRequest.post(`${baseURL.replace(/\/+$/, "")}/images/cancel`))
              }).pipe(Effect.ignore)

              const pollLocalProgress = Effect.gen(function* () {
                if (model.providerID !== "llamacpp" || !jobs.updateProgress) return
                const provider = yield* providers.get(Provider.ID.make("llamacpp"))
                const baseURL = typeof provider?.settings?.baseURL === "string" ? provider.settings.baseURL : undefined
                if (!baseURL) return
                const url = `${baseURL.replace(/\/+$/, "")}/images/progress`
                const ProgressBody = Schema.Struct({
                  active: Schema.Boolean,
                  job: Schema.optional(
                    Schema.Struct({
                      item_index: Schema.optional(Schema.Number),
                      item_count: Schema.optional(Schema.Number),
                    }),
                  ),
                  progress: Schema.optional(
                    Schema.Struct({
                      step: Schema.optional(Schema.Number),
                      total_steps: Schema.optional(Schema.Number),
                      fraction: Schema.optional(Schema.Number),
                      eta_s: Schema.optional(Schema.Number),
                    }),
                  ),
                })
                const tick = http.execute(HttpClientRequest.get(url)).pipe(
                  Effect.flatMap(HttpClientResponse.filterStatusOk),
                  Effect.flatMap(HttpClientResponse.schemaBodyJson(ProgressBody)),
                  Effect.flatMap((body) => {
                    if (!body.active || !body.progress) return Effect.void
                    const j = body.job
                    const p = body.progress
                    const parts = [
                      j?.item_count !== undefined && j.item_count > 1 && j.item_index !== undefined
                        ? `image ${j.item_index}/${j.item_count}`
                        : "",
                      p.step !== undefined && p.total_steps !== undefined ? `step ${p.step}/${p.total_steps}` : "",
                      p.fraction !== undefined ? `${Math.round(p.fraction * 100)}%` : "",
                      p.eta_s !== undefined ? `ETA ~${Math.round(p.eta_s)}s` : "",
                    ].filter(Boolean)
                    if (parts.length === 0) return Effect.void
                    return jobs.updateProgress!({
                      id,
                      title: `${jobTitle} (${parts.join(" · ")})`,
                      metadata: { progress: p, ...(j ? { job: j } : {}) },
                    })
                  }),
                  Effect.ignore,
                )
                yield* tick.pipe(Effect.repeat(Schedule.spaced(Duration.seconds(8))))
              })

              const targetProvider = yield* providers.get(model.providerID)
              const targetBaseURL =
                typeof targetProvider?.settings?.baseURL === "string" ? targetProvider.settings.baseURL : undefined
              // Local providers share GPU/unified memory with the active chat model; mechanically wait until the
              // session yields (goes idle) before firing the HTTP request so we never race with the chat turn.
              const deferUntilIdle = MediaGate.isLocalMediaProvider(model.providerID, targetBaseURL)

              // Everything that needs the user or can fail fast happened above; the paid call runs as a background job.
              const run = Effect.gen(function* () {
                if (deferUntilIdle) {
                  if (jobs.updateProgress) {
                    yield* jobs
                      .updateProgress({
                        id,
                        title: `${jobTitle} (waiting for turn to finish)`,
                        metadata: { phase: "waiting_idle" },
                      })
                      .pipe(Effect.ignore)
                  }
                  if (Option.isSome(execution)) {
                    yield* execution.value.awaitIdle(context.sessionID)
                  }
                  if (jobs.updateProgress) {
                    yield* jobs
                      .updateProgress({
                        id,
                        title: jobTitle,
                        metadata: { phase: "generating" },
                      })
                      .pipe(Effect.ignore)
                  }
                }
                const baseProviderOptions: Record<string, unknown> = {
                  ...(reviewed.width !== undefined && reviewed.height !== undefined
                    ? { size: `${reviewed.width}x${reviewed.height}` }
                    : {}),
                  ...(reviewed.seed !== undefined ? { seed: reviewed.seed } : {}),
                  ...(reviewed.cfg_scale !== undefined ? { cfg_scale: reviewed.cfg_scale } : {}),
                  ...(reviewed.steps !== undefined ? { steps: reviewed.steps } : {}),
                  ...(reviewed.negative_prompt !== undefined ? { negative_prompt: reviewed.negative_prompt } : {}),
                  ...(reviewed.strength !== undefined ? { denoising_strength: reviewed.strength } : {}),
                  ...(reviewed.sampler_name !== undefined ? { sampler_name: reviewed.sampler_name } : {}),
                }
                const progressFiber = yield* Effect.forkDetach(pollLocalProgress)
                const modelRef = Model.Ref.make({
                  providerID: model.providerID,
                  id: model.id,
                  ...(variant ? { variant } : {}),
                })
                const runGeneration = Effect.gen(function* () {
                  if (isBatch && !deferUntilIdle) {
                    // Remote providers do not accept a multi-prompt `prompts` array; execute each prompt sequentially in one job.
                    const collected: Array<{ readonly data: string }> = []
                    for (let idx = 0; idx < effectivePrompts.length; idx += 1) {
                      if (jobs.updateProgress) {
                        yield* jobs
                          .updateProgress({
                            id,
                            title: `${jobTitle} (image ${idx + 1}/${effectivePrompts.length})`,
                            metadata: { phase: "generating", item_index: idx + 1, item_count: effectivePrompts.length },
                          })
                          .pipe(Effect.ignore)
                      }
                      const single = yield* generate.image({
                        model: modelRef,
                        prompt: effectivePrompts[idx],
                        n: 1,
                        ...(images ? { images } : {}),
                        ...(Object.keys(baseProviderOptions).length > 0 ? { providerOptions: baseProviderOptions } : {}),
                      })
                      const first = single.images[0]
                      if (!first) return yield* Effect.fail(new Error(`${ref} returned no image for prompt ${idx + 1}.`))
                      collected.push(first)
                    }
                    return { images: collected, native: undefined as Record<string, unknown> | undefined }
                  }
                  const providerOptions: Record<string, unknown> = {
                    ...baseProviderOptions,
                    ...(isBatch ? { prompts: effectivePrompts } : {}),
                  }
                  const singleOrLocalBatch = yield* generate.image({
                    model: modelRef,
                    prompt: effectivePrompt,
                    n: 1,
                    ...(images ? { images } : {}),
                    ...(Object.keys(providerOptions).length > 0 ? { providerOptions } : {}),
                  })
                  return { images: singleOrLocalBatch.images, native: singleOrLocalBatch.native }
                }).pipe(
                  Effect.timeoutOrElse({
                    duration: generateTimeout,
                    orElse: () =>
                      cancelLocalBackend.pipe(
                        Effect.andThen(
                          Effect.fail(new Error(`Image generation timed out after ${batchTimeoutMinutes} minutes.`)),
                        ),
                      ),
                  }),
                  Effect.ensuring(Fiber.interrupt(progressFiber)),
                )
                const result = yield* runGeneration
                if (result.images.length === 0) return yield* Effect.fail(new Error(`${ref} returned no image.`))

                const savedPaths: string[] = []
                for (let idx = 0; idx < result.images.length; idx += 1) {
                  const image = result.images[idx]
                  const bytes = Buffer.from(image.data, "base64")
                  const detected = Mime.detectMedia(bytes)
                  const declared = "mime" in image && image.mime ? Mime.essence(image.mime) : undefined
                  const ext =
                    (detected ? EXTENSIONS[detected] : undefined) ??
                    (declared ? EXTENSIONS[declared] : undefined) ??
                    ".png"
                  const itemStem = !isBatch
                    ? stem
                    : target
                      ? `${stem}-${idx + 1}`
                      : path.join(
                          defaultDir,
                          MediaRemoteGate.defaultMediaFilename(effectivePrompts[idx] ?? effectivePrompt, `${id}_${idx + 1}`),
                        )
                  const file = itemStem + ext
                  // The edit prompt covered the requested path. Re-check deny rules before writing once the background
                  // call finishes, and ask before replacing a different existing file.
                  const saved = target
                    ? yield* Effect.gen(function* () {
                        const changed = file !== target.absolute
                        const actual =
                          changed && base ? yield* access.resolve({ path: file, base, kind: "file" }) : target
                        if (actual.externalDirectory) {
                          yield* permission.assertNotDenied({
                            action: "external_directory",
                            resources: [actual.externalDirectory.resource],
                            ...Permission.invocation(context),
                          })
                        }
                        const replaces =
                          changed &&
                          (yield* files.stat(actual.absolute).pipe(
                            Effect.as(true),
                            Effect.catchTag("Environment.NotFound", () => Effect.succeed(false)),
                          ))
                        const request = {
                          action: "edit",
                          resources: [actual.resource],
                          ...Permission.invocation(context),
                        }
                        yield* replaces
                          ? permission.assert({ ...request, save: [FileAccess.always(actual)] })
                          : permission.assertNotDenied(request)
                        return actual.absolute
                      })
                    : file
                  yield* files.write(saved, bytes)
                  savedPaths.push(saved)
                }

                const sd = (
                  result.native?.[model.providerID] as
                    | { sdMetrics?: { duration_s?: number; steps?: number; seconds_per_step?: number } }
                    | undefined
                )?.sdMetrics
                const timing =
                  sd?.duration_s !== undefined
                    ? ` Took ${Math.round(sd.duration_s)}s${sd.steps !== undefined ? `, ${sd.steps} steps` : ""}${sd.seconds_per_step !== undefined ? ` (${sd.seconds_per_step.toFixed(1)}s/step)` : ""}.`
                    : ""
                const sessionInfo = yield* sessions
                  .get(context.sessionID)
                  .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.undefined))
                const chatModel = sessionInfo?.model
                  ? (yield* models.available(["chat"])).find(
                      (item) => item.providerID === sessionInfo.model?.providerID && item.id === sessionInfo.model?.id,
                    )
                  : undefined
                const viewHint =
                  chatModel && !acceptsImages(chatModel)
                    ? "Share these file paths with the user so they can open them. Do NOT call the read tool on these images because your active chat model does not support image input."
                    : "Use the read tool on these paths to view the images."
                if (!isBatch) {
                  const singleHint =
                    chatModel && !acceptsImages(chatModel)
                      ? "Share this file path with the user so they can open it. Do NOT call the read tool on this image because your active chat model does not support image input."
                      : "Use the read tool on this path to view the image."
                  return `Image request finished. Saved image: ${savedPaths[0]} (${ref}).${timing}\n${singleHint}`
                }
                const listed = savedPaths.map((p, i) => `${i + 1}. ${p}`).join("\n")
                return `Image batch finished (${savedPaths.length}/${effectivePrompts.length} images, ${ref}).${timing}\nSaved images:\n${listed}\n${viewHint}`
              }).pipe(
                Effect.onInterrupt(() => cancelLocalBackend),
                // The job keeps this text, so a restart can still deliver the outcome.
                Effect.mapError((error) => new Error(`Image request failed for ${stem}: ${error.message}`)),
              )
              yield* jobs.start({
                id,
                notificationID,
                type: name,
                title: jobTitle,
                metadata: {
                  sessionID: context.sessionID,
                  path: stem,
                  model: ref,
                  ...(isBatch ? { count: effectivePrompts.length } : {}),
                },
                recovery: { kind: "image", sessionID: context.sessionID, path: stem, model: ref },
                background: true,
                run,
              })
              yield* notifyWhenDone({ sessionID: context.sessionID, id, notificationID, file: stem })
              const queueHeadline = isBatch
                ? `Image batch job ${id} (${effectivePrompts.length} images, timeout ${batchTimeoutMinutes} min) ${deferUntilIdle ? "queued" : "started"} in the background with ${ref}. Files will be saved under ${target ? `${stem}-1..${effectivePrompts.length}` : defaultDir} with their real format extension; the notice gives the exact paths.${note}`
                : `Image job ${id} ${deferUntilIdle ? "queued" : "started"} in the background with ${ref}. It will be saved as ${stem} with the extension of its real format (.png, .jpg, .webp or .gif); the notice gives the exact path.${note}`
              return {
                output: (deferUntilIdle
                  ? [
                      queueHeadline,
                      "IMPORTANT: Because this local image model shares memory with your active chat model, image generation will NOT start until you finish your current turn and hand back the session (idle).",
                      "Briefly tell the user what you queued and end your response right away so generation can begin immediately.",
                      "You will be notified automatically when it finishes or fails.",
                      "DO NOT sleep, poll, check whether the file exists, or request the same image again while it runs.",
                    ]
                  : [
                      queueHeadline,
                      "You will be notified automatically when it finishes or fails.",
                      "DO NOT sleep, poll, check whether the file exists, or request the same image again while it runs.",
                      startedHint(flags.current().full_codemode.enabled),
                    ]
                ).join("\n"),
                metadata: {
                  path: stem,
                  model: ref,
                  jobID: id,
                  ...(isBatch ? { count: effectivePrompts.length } : {}),
                  ...(deferUntilIdle ? { deferredUntilIdle: true } : {}),
                },
              }
            }).pipe(Effect.mapError(toolFailure("Unable to generate image"))),
        })
      })
      .pipe(Effect.orDie)
  }),
}

/** The newest image model from the session's provider, preferring edit vs. create models to match the operation. */
export function defaultModel(
  available: readonly Model.Info[],
  input: { readonly providerID?: string; readonly images: boolean },
) {
  const candidates = input.images ? available.filter(acceptsImages) : available
  const matchesMode = (model: Model.Info) =>
    input.images ? MediaGate.isEditImageModel(model) : !MediaGate.isEditImageModel(model)
  return (
    candidates.find((model) => model.providerID === input.providerID && matchesMode(model)) ??
    candidates.find((model) => model.providerID === input.providerID) ??
    candidates.find(matchesMode) ??
    candidates[0]
  )
}

// Read per field so a later config that sets other experimental options doesn't hide this one.
function imageGenerate(entries: readonly Entry[]) {
  return entries.findLast(
    (entry): entry is Document => entry.type === "document" && entry.info.experimental?.image_generate !== undefined,
  )?.info.experimental?.image_generate
}

function configuredModel(entries: readonly Entry[]) {
  const value = imageGenerate(entries)
  return typeof value === "object" ? value.model : undefined
}

function configuredMaxBatchPrompts(entries: readonly Entry[]): number {
  const value = imageGenerate(entries)
  if (typeof value === "object" && typeof value.max_batch_prompts === "number") {
    return Math.max(1, Math.min(32, Math.trunc(value.max_batch_prompts)))
  }
  return DEFAULT_MAX_BATCH_PROMPTS
}

function configuredTimeoutPerImageMinutes(entries: readonly Entry[]): number {
  const value = imageGenerate(entries)
  if (typeof value === "object" && typeof value.timeout_per_image_minutes === "number") {
    return Math.max(1, Math.min(60, Math.trunc(value.timeout_per_image_minutes)))
  }
  return DEFAULT_TIMEOUT_PER_IMAGE_MINUTES
}

function acceptsImages(model: Model.Info) {
  return model.capabilities.input.some((item) => item.startsWith("image"))
}

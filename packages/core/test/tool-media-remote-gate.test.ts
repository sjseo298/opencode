import { describe, expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Form } from "@opencode/core/form"
import { Generate } from "@opencode/core/generate"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { MediaRemoteGate } from "@opencode/core/tool/media-remote-gate"
import { ImageGenerateTool } from "@opencode/core/tool/plugin/image-generate"
import { QuestionTool } from "@opencode/core/tool/plugin/question"
import { VideoGenerateTool } from "@opencode/core/tool/plugin/video-generate"
import { Document, Event, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import type { ImageRequest, ImageResult } from "@opencode/schema/generate"
import { MediaGate } from "@opencode/schema/media-gate"
import { Effect, Exit, Layer, Stream } from "effect"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, toolIdentity } from "./lib/tool"
import { makePluginTestLayer } from "./plugin/fixture"

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
const MP4 = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])

const fixture = {
  imageRequests: [] as ImageRequest[],
  videoStarts: [] as Generate.VideoInput[],
}

const it = testEffect(
  makePluginTestLayer(
    permissionLayer({ assert: () => Effect.void, assertNotDenied: () => Effect.void }),
    Layer.succeed(
      Generate.Service,
      Generate.Service.of({
        text: () => Effect.succeed(""),
        image: (input) =>
          Effect.sync(() => fixture.imageRequests.push(input)).pipe(
            Effect.as({ images: [{ type: "image", data: PNG, mime: "image/png" }] } satisfies ImageResult),
          ),
        decisions: () => Effect.die("unused"),
        transcription: () => Effect.die("unused"),
        speech: () => Effect.die("unused"),
        video: {
          start: (input) =>
            Effect.sync(() => fixture.videoStarts.push(input)).pipe(
              Effect.as({ id: `vid-${fixture.videoStarts.length}` }),
            ),
          status: () => Effect.succeed({ status: "completed" } as const),
          result: () => Effect.succeed([{ mime: "video/mp4", stream: Stream.make(MP4) }]),
          cancel: () => Effect.void,
        },
      }),
    ),
  ),
)

const addModel = (
  providerID: string,
  id: string,
  type: "image" | "video",
  options?: { readonly baseURL?: string; readonly acceptsImages?: boolean },
) =>
  Effect.gen(function* () {
    const catalog = yield* Provider.Service
    yield* catalog.transform((editor) => {
      if (options?.baseURL) {
        editor.update(Provider.ID.make(providerID), (provider) => {
          provider.settings = { ...provider.settings, baseURL: options.baseURL }
        })
      }
      editor.models.update(Provider.ID.make(providerID), Model.ID.make(id), (model) => {
        model.type = type
        if (options?.acceptsImages) {
          model.capabilities = { ...model.capabilities, input: ["text", "image"] }
        }
      })
    })
  })

const setPolicy = (experimental: Partial<ConfigExperimental.Info>) =>
  Effect.gen(function* () {
    const config = yield* Config.Test
    yield* config.setEntries([
      new Document({
        type: "document",
        info: new Info({ experimental: new ConfigExperimental.Info(experimental) }),
      }),
    ])
    const bus = yield* Bus.Service
    yield* bus.publish(Event.Updated, {})
  })

const setup = (providerID = "openai") =>
  Effect.gen(function* () {
    fixture.imageRequests.length = 0
    fixture.videoStarts.length = 0
    const plugins = yield* Plugin.Service
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const host = yield* PluginHost.make(plugins, "test")
    yield* ImageGenerateTool.Plugin.effect(host)
    yield* VideoGenerateTool.Plugin.effect(host)
    const session = yield* sessions.create({
      location: Location.Ref.make({ directory: location.directory }),
      model: Model.Ref.make({ providerID: Provider.ID.make(providerID), id: Model.ID.make("chat") }),
    })
    const registry = yield* Tool.Service
    const run = (name: string, input: Record<string, unknown>, sessionID = session.id) =>
      executeTool(registry, {
        sessionID,
        ...toolIdentity,
        call: { type: "tool-call", id: `call-${name}-${Math.random()}`, name, input },
      })
    return { session, sessions, location, run }
  })

const answerNextForm = (
  decision: MediaGate.Decision | "cancel",
  onForm?: (form: Form.Info) => void,
) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const forms = yield* Form.Service
    yield* bus.subscribe(Form.Event.Created).pipe(
      Stream.take(1),
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          onForm?.(event.data.form)
          if (decision === "cancel") {
            yield* forms.cancel(event.data.form.id)
            return
          }
          yield* forms.reply({ id: event.data.form.id, answer: { decision } })
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )
  })

describe("MediaRemoteGate", () => {
  it.live("bypasses gate with zero prompts for local llamacpp and loopback image models", () =>
    Effect.gen(function* () {
      yield* addModel("llamacpp", "sd/flux-local", "image")
      yield* addModel("custom-sd", "local-edit", "image", { baseURL: "http://127.0.0.1:29999/v1" })
      const { run } = yield* setup("llamacpp")
      const forms = yield* Form.Service

      const r1 = yield* run(ImageGenerateTool.name, { prompt: "a cat", model: "llamacpp/sd/flux-local" })
      const r2 = yield* run(ImageGenerateTool.name, { prompt: "a dog", model: "custom-sd/local-edit" })

      expect(r1.status).toBe("completed")
      expect(r2.status).toBe("completed")
      expect(yield* forms.list()).toEqual([])
      expect(fixture.imageRequests.map((req) => `${req.model.providerID}/${req.model.id}`)).toEqual([
        "llamacpp/sd/flux-local",
        "custom-sd/local-edit",
      ])
    }),
  )

  it.live("prompts for remote image generation with YOLO autoApproveAnswer metadata and allows once", () =>
    Effect.gen(function* () {
      yield* addModel("openai", "gpt-image-1", "image")
      yield* addModel("llamacpp", "sd/flux-local", "image")
      const { run } = yield* setup("openai")
      const seen: Form.Info[] = []

      yield* answerNextForm("approve_remote_once", (form) => seen.push(form))
      const result = yield* run(ImageGenerateTool.name, { prompt: "sunset over mountains", model: "openai/gpt-image-1" })

      expect(result.status).toBe("completed")
      expect(seen).toHaveLength(1)
      expect(seen[0].metadata?.kind).toBe("question")
      expect(MediaGate.readAutoApproveAnswer(seen[0].metadata)).toEqual({ decision: "approve_remote_once" })
      expect(seen[0].fields[0]?.description).toContain("Creación de nueva imagen")
      const optionValues =
        seen[0].fields[0]?.type === "string" ? seen[0].fields[0].options?.map((opt) => opt.value) : []
      expect(optionValues).toEqual([
        "use_local_once",
        "local_only_session",
        "approve_remote_once",
        "approve_remote_session",
      ])
      expect(fixture.imageRequests.map((req) => `${req.model.providerID}/${req.model.id}`)).toEqual([
        "openai/gpt-image-1",
      ])
    }),
  )

  it.live("redirects to local model once when user chooses use_local_once", () =>
    Effect.gen(function* () {
      yield* addModel("openai", "gpt-image-1", "image")
      yield* addModel("llamacpp", "sd/flux-local", "image")
      const { run } = yield* setup("openai")

      yield* answerNextForm("use_local_once")
      const result = yield* run(ImageGenerateTool.name, { prompt: "a cabin", model: "openai/gpt-image-1" })

      expect(result.status).toBe("completed")
      expect(fixture.imageRequests.map((req) => `${req.model.providerID}/${req.model.id}`)).toEqual([
        "llamacpp/sd/flux-local",
      ])
    }),
  )

  it.live("distinguishes create vs edit local models when redirecting remote image calls", () =>
    Effect.gen(function* () {
      yield* addModel("openai", "gpt-image-1", "image", { acceptsImages: true })
      // Alphabetically creation comes before edit — edit calls must still prefer the edit model!
      yield* addModel("llamacpp", "sd/qwen-image-21-turbo-uncensored.json", "image", { acceptsImages: true })
      yield* addModel("llamacpp", "sd/qwen-image-edit-2511-uncensored.json", "image", { acceptsImages: true })
      const { run, location } = yield* setup("openai")
      yield* Effect.promise(() => fs.writeFile(path.join(location.directory, "src.png"), Buffer.from(PNG, "base64")))
      const seen: Form.Info[] = []

      yield* answerNextForm("use_local_once", (form) => seen.push(form))
      const editResult = yield* run(ImageGenerateTool.name, {
        prompt: "turn sky blue",
        images: ["src.png"],
        model: "openai/gpt-image-1",
      })
      expect(editResult.status).toBe("completed")
      expect(seen[0]?.fields[0]?.description).toContain("Edición de imagen existente")
      expect(seen[0]?.fields[0]?.description).toContain("src.png")

      yield* answerNextForm("use_local_once", (form) => seen.push(form))
      const createResult = yield* run(ImageGenerateTool.name, {
        prompt: "brand new mountain",
        model: "openai/gpt-image-1",
      })
      expect(createResult.status).toBe("completed")
      expect(seen[1]?.fields[0]?.description).toContain("Creación de nueva imagen")

      expect(fixture.imageRequests.map((req) => `${req.model.providerID}/${req.model.id}`)).toEqual([
        "llamacpp/sd/qwen-image-edit-2511-uncensored.json",
        "llamacpp/sd/qwen-image-21-turbo-uncensored.json",
      ])
    }),
  )

  it.live("requires explicit model parameter on generate_image and generate_video", () =>
    Effect.gen(function* () {
      yield* addModel("llamacpp", "sd/flux-local", "image")
      yield* addModel("llamacpp", "wan-local", "video")
      const { run } = yield* setup("llamacpp")

      const img = yield* run(ImageGenerateTool.name, { prompt: "missing model" })
      const vid = yield* run(VideoGenerateTool.name, { prompt: "missing model" })

      expect(img.status).toBe("error")
      expect(vid.status).toBe("error")
      expect(fixture.imageRequests).toEqual([])
      expect(fixture.videoStarts).toEqual([])
    }),
  )

  it.live("resolves defaultMediaOutputDir via OPENCODE_MEDIA_DIR or repository fallback", () =>
    Effect.sync(() => {
      const repoDir = "/tmp/fake-repo-dir"
      expect(MediaRemoteGate.defaultMediaOutputDir(repoDir, { OPENCODE_MEDIA_DIR: "/tmp/custom-media" })).toBe(
        path.resolve("/tmp/custom-media"),
      )
      const filename = MediaRemoteGate.defaultMediaFilename(
        "Neon cyberpunk sunset over mountains!",
        "image_abcdef123456",
        new Date(2026, 11, 6, 8, 51, 33),
      )
      expect(filename).toBe("20261206-085133-neon-cyberpunk-sunset-over-mountains-123456")
    }),
  )

  it.live("lists local models first on invalid model errors and rejects local creation model when editing", () =>
    Effect.gen(function* () {
      yield* addModel("openai", "gpt-image-1", "image", { acceptsImages: true })
      yield* addModel("llamacpp", "sd/flux3-klein-uncensored.json", "image", { acceptsImages: true })
      yield* addModel("llamacpp", "sd/qwen-image-edit-2511-uncensored.json", "image", { acceptsImages: true })
      const { run, location } = yield* setup("llamacpp")
      yield* Effect.promise(() => fs.writeFile(path.join(location.directory, "src.png"), Buffer.from(PNG, "base64")))

      const invalid = yield* run(ImageGenerateTool.name, { prompt: "a cat", model: "llamacpp" })
      expect(invalid.status).toBe("error")
      expect(invalid.error?.message).toContain(
        "Available (prefer local): llamacpp/sd/flux3-klein-uncensored.json [local, create], llamacpp/sd/qwen-image-edit-2511-uncensored.json [local, edit], openai/gpt-image-1 [remote, create].",
      )

      const wrongMode = yield* run(ImageGenerateTool.name, {
        prompt: "edit sky",
        images: ["src.png"],
        model: "llamacpp/sd/flux3-klein-uncensored.json",
      })
      expect(wrongMode.status).toBe("error")
      expect(wrongMode.error?.message).toContain("llamacpp/sd/qwen-image-edit-2511-uncensored.json")
    }),
  )

  it.live("persists local_only_session on session metadata and inherits it in subagents without prompting again", () =>
    Effect.gen(function* () {
      yield* addModel("openai", "gpt-image-1", "image")
      yield* addModel("llamacpp", "sd/flux-local", "image")
      const { session, sessions, run } = yield* setup("openai")
      const asked: Form.Info[] = []

      yield* answerNextForm("local_only_session", (form) => asked.push(form))
      const first = yield* run(ImageGenerateTool.name, { prompt: "first", model: "openai/gpt-image-1" })
      expect(first.status).toBe("completed")
      expect(asked).toHaveLength(1)

      // Subsequent call in same session redirects silently with zero prompts
      const second = yield* run(ImageGenerateTool.name, { prompt: "second", model: "openai/gpt-image-1" })
      expect(second.status).toBe("completed")

      // Child subagent inherits parent's local_only policy
      const child = yield* sessions.create({
        parentID: session.id,
        model: Model.Ref.make({ providerID: Provider.ID.make("openai"), id: Model.ID.make("chat") }),
      })
      const third = yield* run(ImageGenerateTool.name, { prompt: "third", model: "openai/gpt-image-1" }, child.id)
      expect(third.status).toBe("completed")

      const updated = yield* sessions.get(session.id)
      expect(MediaGate.readSessionPolicy(updated.metadata, "image")).toBe("local_only")
      expect(fixture.imageRequests.map((req) => `${req.model.providerID}/${req.model.id}`)).toEqual([
        "llamacpp/sd/flux-local",
        "llamacpp/sd/flux-local",
        "llamacpp/sd/flux-local",
      ])
    }),
  )

  it.live("cancelling the approval form aborts with QuestionTool.CancelledError without calling remote API", () =>
    Effect.gen(function* () {
      yield* addModel("openai", "gpt-image-1", "image")
      const { run } = yield* setup("openai")

      yield* answerNextForm("cancel")
      const exit = yield* Effect.exit(run(ImageGenerateTool.name, { prompt: "blocked", model: "openai/gpt-image-1" }))

      expect(Exit.isFailure(exit)).toBe(true)
      const defect = exit._tag === "Failure" ? exit.cause.reasons.find((r) => r._tag === "Die")?.defect : undefined
      expect(defect).toBeInstanceOf(QuestionTool.CancelledError)
      expect(fixture.imageRequests).toEqual([])
    }),
  )

  it.live("fails cleanly when local_only is active and no compatible local image model exists", () =>
    Effect.gen(function* () {
      yield* addModel("openai", "gpt-image-1", "image")
      yield* setPolicy({ image_generate: { remote_policy: "local_only" } })
      const { run } = yield* setup("openai")

      const result = yield* run(ImageGenerateTool.name, { prompt: "no local available", model: "openai/gpt-image-1" })

      expect(result.status).toBe("error")
      expect(result.error?.message).toContain("local-only policy")
      expect(fixture.imageRequests).toEqual([])
    }),
  )

  it.live("unattended mode with remote_policy: ask redirects to local model when available and fails when absent", () =>
    Effect.gen(function* () {
      yield* addModel("openai", "gpt-image-1", "image")
      const { run } = yield* setup("openai")

      const noLocal = yield* run(ImageGenerateTool.name, {
        prompt: "headless no local",
        model: "openai/gpt-image-1",
      }).pipe(Effect.provideService(Permission.Unattended, []))
      expect(noLocal.status).toBe("error")
      expect(noLocal.error?.message).toContain("unattended mode")
      expect(fixture.imageRequests).toEqual([])

      yield* addModel("llamacpp", "sd/flux-local", "image")
      const withLocal = yield* run(ImageGenerateTool.name, {
        prompt: "headless with local",
        model: "openai/gpt-image-1",
      }).pipe(Effect.provideService(Permission.Unattended, []))
      expect(withLocal.status).toBe("completed")
      expect(fixture.imageRequests.map((req) => `${req.model.providerID}/${req.model.id}`)).toEqual([
        "llamacpp/sd/flux-local",
      ])
    }),
  )

  it.live("enforces the same mechanical gate for generate_video (prompt, local redirect, unattended)", () =>
    Effect.gen(function* () {
      yield* addModel("openai", "sora-2", "video")
      yield* addModel("llamacpp", "wan-local", "video")
      const { run } = yield* setup("openai")
      const seen: Form.Info[] = []

      yield* answerNextForm("local_only_session", (form) => seen.push(form))
      const first = yield* run(VideoGenerateTool.name, { prompt: "ocean waves", model: "openai/sora-2" })
      expect(first.status).toBe("completed")
      expect(seen).toHaveLength(1)
      expect(MediaGate.readAutoApproveAnswer(seen[0].metadata)).toEqual({ decision: "approve_remote_once" })

      // Second video call in same session redirects without prompting
      const second = yield* run(VideoGenerateTool.name, { prompt: "forest rain", model: "openai/sora-2" })
      expect(second.status).toBe("completed")
      expect(fixture.videoStarts.map((req) => `${req.model.providerID}/${req.model.id}`)).toEqual([
        "llamacpp/wan-local",
        "llamacpp/wan-local",
      ])
    }),
  )

  it.live("forwards image variation options (seed, cfg_scale, steps, negative_prompt, strength, sampler_name)", () =>
    Effect.gen(function* () {
      yield* addModel("llamacpp", "sd/flux3-klein-uncensored.json", "image")
      const { run } = yield* setup("llamacpp")

      const result = yield* run(ImageGenerateTool.name, {
        prompt: "portrait with dramatic lighting",
        model: "llamacpp/sd/flux3-klein-uncensored.json",
        width: 512,
        height: 768,
        seed: 98765,
        cfg_scale: 4.5,
        steps: 12,
        negative_prompt: "blurry, watermark",
        strength: 0.75,
        sampler_name: "euler",
      })
      expect(result.status).toBe("completed")
      expect(fixture.imageRequests[0]?.providerOptions).toEqual({
        size: "512x768",
        seed: 98765,
        cfg_scale: 4.5,
        steps: 12,
        negative_prompt: "blurry, watermark",
        denoising_strength: 0.75,
        sampler_name: "euler",
      })
    }),
  )

  it.live("mechanically prompts user to pick the image model when user asks for another model", () =>
    Effect.gen(function* () {
      expect(MediaRemoteGate.requestsOtherModel("prueba con otro llm")).toBe(true)
      expect(MediaRemoteGate.requestsOtherModel("usa otro modelo para generar la imagen")).toBe(true)
      expect(MediaRemoteGate.requestsOtherModel("try a different model")).toBe(true)
      expect(MediaRemoteGate.requestsOtherModel("genera una imagen de un gato")).toBe(false)

      yield* addModel("llamacpp", "sd/flux3-klein-uncensored.json", "image")
      yield* addModel("llamacpp", "sd/qwen-image-21-turbo-uncensored.json", "image")
      const { session, sessions } = yield* setup("llamacpp")
      const bus = yield* Bus.Service
      const forms = yield* Form.Service
      const models = yield* Model.Service
      const providers = yield* Provider.Service
      const available = yield* models.available(["image"])
      const flux = available.find((item) => item.id === "sd/flux3-klein-uncensored.json")!
      const seen: Form.Info[] = []

      yield* bus.subscribe(Form.Event.Created).pipe(
        Stream.take(1),
        Stream.runForEach((event) => {
          seen.push(event.data.form)
          return forms.reply({
            id: event.data.form.id,
            answer: { model: "llamacpp/sd/qwen-image-21-turbo-uncensored.json" },
          })
        }),
        Effect.forkScoped({ startImmediately: true }),
      )

      const picked = yield* MediaRemoteGate.confirmModelSelection(
        {
          kind: "image",
          model: flux,
          available,
          operation: "create",
          prompt: "second image with another model",
          sessionID: session.id,
          tool: { messageID: toolIdentity.messageID, id: Tool.CallID.make("call-pick") },
        },
        {
          forms,
          providers,
          sessions: {
            get: sessions.get,
            setMetadata: sessions.setMetadata,
            messages: () =>
              Effect.succeed([
                {
                  id: toolIdentity.messageID,
                  type: "user",
                  text: "prueba con otro llm para esta imagen",
                } as never,
              ]),
          },
        },
      )

      expect(seen).toHaveLength(1)
      expect(seen[0]?.metadata?.gate).toBe("select_image_model")
      expect(`${picked.model.providerID}/${picked.model.id}`).toBe("llamacpp/sd/qwen-image-21-turbo-uncensored.json")
    }),
  )

  it.live("always opens interactive image review form in user sessions and applies user overrides (skipped in unattended)", () =>
    Effect.gen(function* () {
      yield* addModel("llamacpp", "sd/flux3-klein-uncensored.json", "image")
      yield* addModel("llamacpp", "sd/qwen-image-21-turbo-uncensored.json", "image")
      const { session, sessions } = yield* setup("llamacpp")
      const bus = yield* Bus.Service
      const forms = yield* Form.Service
      const models = yield* Model.Service
      const providers = yield* Provider.Service
      const available = yield* models.available(["image"])
      const flux = available.find((item) => item.id === "sd/flux3-klein-uncensored.json")!
      const seen: Form.Info[] = []

      const userSessions = {
        get: sessions.get,
        setMetadata: sessions.setMetadata,
        messages: () =>
          Effect.succeed([
            {
              id: toolIdentity.messageID,
              type: "user",
              text: "genera una imagen de un paisaje futurista",
            } as never,
          ]),
      }

      yield* bus.subscribe(Form.Event.Created).pipe(
        Stream.take(1),
        Stream.runForEach((event) => {
          seen.push(event.data.form)
          return forms.reply({
            id: event.data.form.id,
            answer: {
              model: "llamacpp/sd/qwen-image-21-turbo-uncensored.json",
              prompt: "paisaje futurista al atardecer con lluvia neon",
              size: "768x1024",
              negative_prompt: "blurry, watermark",
              seed: 777,
              cfg_scale: 4.0,
              steps: 10,
            },
          })
        }),
        Effect.forkScoped({ startImmediately: true }),
      )

      const reviewed = yield* MediaRemoteGate.reviewImageGeneration(
        {
          model: flux,
          available,
          operation: "create",
          prompt: "paisaje futurista",
          width: 512,
          height: 512,
          sessionID: session.id,
          tool: { messageID: toolIdentity.messageID, id: Tool.CallID.make("call-review") },
        },
        { forms, providers, sessions: userSessions },
      )

      expect(seen).toHaveLength(1)
      expect(seen[0]?.metadata?.gate).toBe("configure_image_generation")
      expect(`${reviewed.model.providerID}/${reviewed.model.id}`).toBe("llamacpp/sd/qwen-image-21-turbo-uncensored.json")
      expect(reviewed.prompt).toBe("paisaje futurista al atardecer con lluvia neon")
      expect(reviewed.width).toBe(768)
      expect(reviewed.height).toBe(1024)
      expect(reviewed.negative_prompt).toBe("blurry, watermark")
      expect(reviewed.seed).toBe(777)
      expect(reviewed.cfg_scale).toBe(4.0)
      expect(reviewed.steps).toBe(10)

      // In unattended mode, skips the interactive form and passes agent params through
      const unattendedReviewed = yield* MediaRemoteGate.reviewImageGeneration(
        {
          model: flux,
          available,
          operation: "create",
          prompt: "paisaje futurista",
          width: 512,
          height: 512,
          sessionID: session.id,
          tool: { messageID: toolIdentity.messageID, id: Tool.CallID.make("call-review-headless") },
        },
        { forms, providers, sessions: userSessions },
      ).pipe(Effect.provideService(Permission.Unattended, []))

      expect(`${unattendedReviewed.model.providerID}/${unattendedReviewed.model.id}`).toBe(
        "llamacpp/sd/flux3-klein-uncensored.json",
      )
      expect(unattendedReviewed.prompt).toBe("paisaje futurista")
      expect(unattendedReviewed.width).toBe(512)
      expect(unattendedReviewed.height).toBe(512)
    }),
  )
})

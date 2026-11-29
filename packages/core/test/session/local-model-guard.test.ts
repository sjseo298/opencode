import { beforeEach, describe, expect, test } from "bun:test"
import { isLocalModelProvider } from "@opencode/schema/objectives"
import { LocalModelGuard } from "@opencode/core/session/local-model-guard"

describe("LocalModelGuard (4-layer OOM protection)", () => {
  beforeEach(() => {
    LocalModelGuard.resetLocalModelGuard()
  })

  test("Layer 1: bypasses cloud providers immediately with zero delay or probes", async () => {
    expect(isLocalModelProvider("alibaba-token-plan")).toBe(false)
    expect(isLocalModelProvider("anthropic", "https://api.anthropic.com/v1")).toBe(false)
    expect(isLocalModelProvider("llamacpp")).toBe(true)
    expect(isLocalModelProvider("custom", "http://127.0.0.1:8080/v1")).toBe(true)

    let slept = 0
    let probed = 0
    const res = await LocalModelGuard.guardLocalModelTransition({
      providerID: "alibaba-token-plan",
      modelID: "qwen3-coder-plus",
      baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      sleep: async (ms) => {
        slept += ms
      },
      fetchFn: async () => {
        probed += 1
        return new Response("ok", { status: 200 })
      },
    })

    expect(res.guarded).toBe(false)
    expect(res.switched).toBe(false)
    expect(slept).toBe(0)
    expect(probed).toBe(0)
  })

  test("Layer 2 & 3: same local model skips cooldown; switching models enforces cooldown + /health polling", async () => {
    const sleeps: number[] = []
    const probes: string[] = []
    let clock = 1_000
    const fakeSleep = async (ms: number) => {
      sleeps.push(ms)
      clock += ms
    }

    // First local model load (cold start) skips unload cooldown, but actively probes /health until ready
    const first = await LocalModelGuard.guardLocalModelTransition({
      providerID: "llamacpp",
      modelID: "plan-model.gguf",
      baseURL: "http://127.0.0.1:8080/v1",
      switchDelayMs: 5_000,
      readyTimeoutMs: 30_000,
      sleep: fakeSleep,
      now: () => clock,
      fetchFn: async (url) => {
        probes.push(url)
        return new Response(JSON.stringify({ status: "ok" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      },
    })
    expect(first.guarded).toBe(true)
    expect(first.switched).toBe(false)
    expect(first.probeStatus).toBe("ready")
    expect(sleeps).toEqual([])
    expect(probes).toEqual(["http://127.0.0.1:8080/health"])
    probes.length = 0

    // Repeating same local model skips cooldown
    const same = await LocalModelGuard.guardLocalModelTransition({
      providerID: "llamacpp",
      modelID: "plan-model.gguf",
      baseURL: "http://127.0.0.1:8080/v1",
      switchDelayMs: 5_000,
      readyTimeoutMs: 30_000,
      sleep: fakeSleep,
      now: () => clock,
    })
    expect(same.switched).toBe(false)
    expect(sleeps).toEqual([])

    // Switching to compaction/execution model triggers cooldown + retries 503 until 200 OK
    let attempt = 0
    const switched = await LocalModelGuard.guardLocalModelTransition({
      providerID: "llamacpp",
      modelID: "exec-model.gguf",
      baseURL: "http://127.0.0.1:8080/v1",
      switchDelayMs: 5_000,
      readyTimeoutMs: 30_000,
      sleep: fakeSleep,
      now: () => clock,
      fetchFn: async (url) => {
        probes.push(url)
        attempt += 1
        if (attempt < 3) {
          return new Response(JSON.stringify({ status: "loading model" }), {
            status: 503,
            headers: { "content-type": "application/json" },
          })
        }
        return new Response(JSON.stringify({ status: "ok" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      },
    })

    expect(switched.guarded).toBe(true)
    expect(switched.switched).toBe(true)
    expect(switched.probeStatus).toBe("ready")
    expect(sleeps[0]).toBe(5_000)
    expect(probes).toEqual([
      "http://127.0.0.1:8080/health",
      "http://127.0.0.1:8080/health",
      "http://127.0.0.1:8080/health",
    ])
  })

  test("Layer 3: falls back from /health (404) to /props", async () => {
    const probes: string[] = []
    let clock = 0

    await LocalModelGuard.guardLocalModelTransition({
      providerID: "llamacpp",
      modelID: "model-a",
      baseURL: "http://127.0.0.1:8081/v1",
      readyTimeoutMs: 0,
    })

    const res = await LocalModelGuard.guardLocalModelTransition({
      providerID: "llamacpp",
      modelID: "model-b",
      baseURL: "http://127.0.0.1:8081/v1",
      switchDelayMs: 0,
      readyTimeoutMs: 10_000,
      sleep: async (ms) => {
        clock += ms
      },
      now: () => clock,
      fetchFn: async (url) => {
        probes.push(url)
        if (url.endsWith("/health")) return new Response("not found", { status: 404 })
        return new Response(JSON.stringify({ total_slots: 2 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      },
    })

    expect(res.probeStatus).toBe("ready")
    expect(probes).toEqual(["http://127.0.0.1:8081/health", "http://127.0.0.1:8081/props"])
  })

  test("Layer 4: serializes concurrent switches targeting the same local endpoint", async () => {
    const order: string[] = []

    await LocalModelGuard.guardLocalModelTransition({
      providerID: "llamacpp",
      modelID: "model-0",
      baseURL: "http://127.0.0.1:8082/v1",
      readyTimeoutMs: 0,
    })

    const p1 = LocalModelGuard.guardLocalModelTransition({
      providerID: "llamacpp",
      modelID: "model-1",
      baseURL: "http://127.0.0.1:8082/v1",
      switchDelayMs: 15,
      readyTimeoutMs: 0,
      sleep: async (ms) => {
        order.push("start:1")
        await new Promise((r) => setTimeout(r, ms))
        order.push("end:1")
      },
    })

    const p2 = LocalModelGuard.guardLocalModelTransition({
      providerID: "llamacpp",
      modelID: "model-2",
      baseURL: "http://127.0.0.1:8082/v1",
      switchDelayMs: 5,
      readyTimeoutMs: 0,
      sleep: async (ms) => {
        order.push("start:2")
        await new Promise((r) => setTimeout(r, ms))
        order.push("end:2")
      },
    })

    await Promise.all([p1, p2])
    expect(order).toEqual(["start:1", "end:1", "start:2", "end:2"])
  })
})

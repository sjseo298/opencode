export * as AlibabaOAuthBridge from "./alibaba-oauth-bridge.js"

const CONSOLE_ORIGIN = "https://modelstudio.console.alibabacloud.com"

export interface MainChannelCallbackRequest {
  readonly state: string
  readonly method: string
  readonly url: URL
  readonly origin?: string
  readonly contentType?: string
  readonly body: string
  readonly requestPrivateNetwork?: boolean
}

export interface MainChannelCallbackResponse {
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
}

export type MainChannelCallbackHandler = (
  request: MainChannelCallbackRequest,
) => Promise<MainChannelCallbackResponse>

const pendingHandlers = new Map<string, MainChannelCallbackHandler>()

export function isAllowedAlibabaOrigin(origin: string | undefined): boolean {
  if (!origin) return true
  return origin === CONSOLE_ORIGIN || /^https:\/\/[a-z0-9-]+\.alibabacloud\.com$/i.test(origin)
}

export function register(state: string, handler: MainChannelCallbackHandler): () => void {
  pendingHandlers.set(state, handler)
  return () => {
    if (pendingHandlers.get(state) === handler) {
      pendingHandlers.delete(state)
    }
  }
}

export function unregister(state: string): void {
  pendingHandlers.delete(state)
}

export function hasPending(state: string): boolean {
  return pendingHandlers.has(state)
}

export function clear(): void {
  pendingHandlers.clear()
}

export async function handle(
  request: MainChannelCallbackRequest,
): Promise<MainChannelCallbackResponse | undefined> {
  const handler = pendingHandlers.get(request.state)
  if (!handler) return undefined

  const baseHeaders: Record<string, string> = {
    "Cache-Control": "no-store",
    Vary: "Origin, Access-Control-Request-Private-Network",
  }

  if (!isAllowedAlibabaOrigin(request.origin)) {
    return {
      status: 403,
      headers: { ...baseHeaders, "Content-Type": "text/plain; charset=utf-8" },
      body: "Origin not allowed",
    }
  }

  if (request.origin) {
    baseHeaders["Access-Control-Allow-Origin"] = request.origin
  }

  if (request.method === "OPTIONS") {
    if (request.origin && request.requestPrivateNetwork) {
      baseHeaders["Access-Control-Allow-Private-Network"] = "true"
    }
    return {
      status: 204,
      headers: {
        ...baseHeaders,
        "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      },
      body: "",
    }
  }

  const response = await handler(request)
  return {
    status: response.status,
    headers: { ...baseHeaders, ...response.headers },
    body: response.body,
  }
}

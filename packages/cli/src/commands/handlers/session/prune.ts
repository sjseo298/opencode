import { confirm } from "@clack/prompts"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/effect/service"
import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ServerConnection } from "../../../services/server-connection"
import { handlePromptErrors, prompt } from "../../../ui/prompt"

const handler = Effect.fn("cli.session.prune")(function* (
  input: Runtime.Input<typeof Commands.commands.session.commands.prune>,
) {
  const server = yield* ServerConnection.resolve()
  const client = OpenCode.make({ baseUrl: server.endpoint.url, headers: Service.headers(server.endpoint) })

  const project = input.allProjects
    ? undefined
    : (yield* Effect.tryPromise({
        try: (signal) => client.location.get({ location: { directory: process.cwd() } }, { signal }),
        catch: (cause) => cause,
      })).project.id

  const result = yield* Effect.tryPromise({
    try: (signal) =>
      client.experimental.prune(
        {
          olderThanDays: input.olderThan,
          project,
          archivedOnly: input.archivedOnly,
          dryRun: input.dryRun,
        },
        { signal },
      ),
    catch: (cause) => cause,
  })

  if (input.format === "table" && result.pruned.length > 0) {
    process.stdout.write(formatTable(result.pruned) + EOL)
  }

  if (input.dryRun) {
    process.stdout.write(`Would prune ${result.totalPruned} sessions${EOL}`)
    return
  }

  if (!input.yes) {
    const accepted = yield* prompt(() => confirm({ message: `Delete ${result.totalPruned} sessions?`, initialValue: false }))
    if (!accepted) {
      process.stdout.write("Cancelled" + EOL)
      return
    }
  }

  const confirmed = yield* Effect.tryPromise({
    try: (signal) =>
      client.experimental.prune(
        {
          olderThanDays: input.olderThan,
          project,
          archivedOnly: input.archivedOnly,
          dryRun: false,
        },
        { signal },
      ),
    catch: (cause) => cause,
  })

  if (input.format === "json") {
    process.stdout.write(JSON.stringify(confirmed, null, 2) + EOL)
    return
  }

  process.stdout.write(`Pruned ${confirmed.totalPruned} sessions${EOL}`)
})

export default Runtime.handler(Commands.commands.session.commands.prune, (input) =>
  handler(input).pipe(handlePromptErrors),
)

function formatTable(sessions: ReadonlyArray<{ id: string; title?: string; createdAt: number; archived: boolean }>) {
  const now = Date.now()
  return sessions
    .map((session) => {
      const ageInDays = Math.floor((now - session.createdAt) / (1000 * 60 * 60 * 24))
      const title = (session.title ?? "Untitled").replace(/[\r\n\t]/g, " ")
      return [session.id, title, `${ageInDays}d`, session.archived ? "yes" : "no"].join("\t")
    })
    .join(EOL)
}

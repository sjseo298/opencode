import type { ServerRef } from "@opencode/plugin/gui"
import type { TerminalModel } from "./model"
import type { TerminalQuoteTarget } from "./quote"

export type TerminalProps = {
  ptyID: string
  server: ServerRef
  ghostty: TerminalModel["ghostty"]
  quote?: TerminalQuoteTarget
  autoFocus?: boolean
  onAutoFocus?: () => void
  onSubmit?: () => void
  /** The connection failed or closed; the pane shows why and stays until it unmounts. */
  onFailure?: () => void
  class?: string
  /**
   * Drains the one-shot initial input queued for this PTY (e.g. `/terminalAgy`); called once per `<Terminal>`
   * mount, so a remount or reconnect never re-sends the launch command. Returns `undefined` when none is queued.
   */
  takeInitialInput?: () => string | undefined
}

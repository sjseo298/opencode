import { expect, test } from "bun:test"
import {
  AGY_TERMINAL_TITLE,
  buildAgyApprovalNoticePrompt,
  isActiveAgyTerminal,
  isAgyTerminalTitle,
  isBareShellProcess,
} from "../src/persistent-pty.js"

test("isBareShellProcess identifies interactive shells including login and Windows variants", () => {
  expect(isBareShellProcess("zsh")).toBe(true)
  expect(isBareShellProcess("-zsh")).toBe(true)
  expect(isBareShellProcess("/bin/bash")).toBe(true)
  expect(isBareShellProcess("C:\\Windows\\System32\\cmd.exe")).toBe(true)
  expect(isBareShellProcess("pwsh.exe")).toBe(true)
  expect(isBareShellProcess("agy")).toBe(false)
  expect(isBareShellProcess("node")).toBe(false)
  expect(isBareShellProcess(null)).toBe(false)
  expect(isBareShellProcess(undefined)).toBe(false)
})

test("isAgyTerminalTitle matches title or userTitle case-insensitively", () => {
  expect(isAgyTerminalTitle({ title: AGY_TERMINAL_TITLE, userTitle: null })).toBe(true)
  expect(isAgyTerminalTitle({ title: "  antigravity ", userTitle: null })).toBe(true)
  expect(isAgyTerminalTitle({ title: "zsh", userTitle: AGY_TERMINAL_TITLE })).toBe(true)
  expect(isAgyTerminalTitle({ title: "Terminal 1", userTitle: null })).toBe(false)
})

test("isActiveAgyTerminal matches active Antigravity PTYs and rejects bare shells or empty foreground", () => {
  expect(
    isActiveAgyTerminal({ title: AGY_TERMINAL_TITLE, userTitle: null, foregroundProcess: "agy" }),
  ).toBe(true)
  expect(
    isActiveAgyTerminal({ title: AGY_TERMINAL_TITLE, userTitle: null, foregroundProcess: "node" }),
  ).toBe(true)
  expect(
    isActiveAgyTerminal({ title: "zsh", userTitle: AGY_TERMINAL_TITLE, foregroundProcess: "bun" }),
  ).toBe(true)
  expect(
    isActiveAgyTerminal({ title: "Terminal 1", userTitle: null, foregroundProcess: "/usr/local/bin/agy" }),
  ).toBe(true)

  // Must NEVER match when agy exited and left a bare shell or unknown foreground process.
  expect(
    isActiveAgyTerminal({ title: AGY_TERMINAL_TITLE, userTitle: null, foregroundProcess: "zsh" }),
  ).toBe(false)
  expect(
    isActiveAgyTerminal({ title: AGY_TERMINAL_TITLE, userTitle: null, foregroundProcess: "-bash" }),
  ).toBe(false)
  expect(
    isActiveAgyTerminal({ title: AGY_TERMINAL_TITLE, userTitle: null, foregroundProcess: null }),
  ).toBe(false)
  expect(
    isActiveAgyTerminal({ title: "Terminal 1", userTitle: null, foregroundProcess: "node" }),
  ).toBe(false)
})

test("buildAgyApprovalNoticePrompt returns a single-line prompt referencing sessionID and MCP lifecycle", () => {
  const prompt = buildAgyApprovalNoticePrompt({
    sessionID: "ses_abc123",
    title: "Plan con\nsalto de linea\r\ny espacios",
  })
  expect(prompt).not.toContain("\n")
  expect(prompt).not.toContain("\r")
  expect(prompt).toContain("ses_abc123")
  expect(prompt).toContain('("Plan con salto de linea y espacios")')
  expect(prompt).toContain("objectives_update_secondary")
  expect(prompt).toContain("objectives_complete_primary")
})

// Where commands write their log, the progress a person watches, and how they
// ask a person something. The CLI prints the log and asks with Clack when it
// runs in a terminal; tests and pipes capture the log and take every
// default. What a program reads is in the command's result.

import { StrataError } from "./model.ts"

export interface Out {
  /** One message with its icon: "  <icon>  <text>" */
  line(icon: string, text: string): void
  /** A message with ⚠️ that the CLI also lists in its JSON output */
  warn(text: string): void
  /** A plain line */
  raw(text: string): void
}

/** One choice of `Ui.select` */
export interface Choice<T extends string> {
  value: T
  label: string
  hint?: string
}

/** How a command asks a person something. Without a person to ask, each
 * question takes its default. */
export interface Ui {
  /** Whether there is a person to ask */
  readonly interactive: boolean
  confirm(message: string, initial: boolean): Promise<boolean>
  text(message: string, initial: string): Promise<string>
  /** A choice from a list that a search field narrows as the person types.
   * The list starts on `focus`. Without a person, `initial`, or a usage error
   * when there is none. */
  select<T extends string>(
    message: string,
    choices: Choice<T>[],
    options?: { initial?: T; focus?: T },
  ): Promise<T>
  /** Run `work` while showing that something is happening. `work` must not
   * write to the log. */
  spin<T>(message: string, work: () => Promise<T>): Promise<T>
}

/** A message's lines after the first line up with its text, without wrapping
 * to the terminal's width */
function format(icon: string, text: string): string {
  const [first, ...rest] = text.trim().split("\n")
  return [`  ${icon}  ${first}`, ...rest.map((line) => `      ${line}`)].join("\n")
}

/** Print an error as the command line does: each of its messages with 🛑 */
export function printError(out: Out, error: StrataError): void {
  for (const message of error.messages) out.line("🛑", message)
}

export const consoleOut: Out = {
  line: (icon, text) => console.log(format(icon, text)),
  warn: (text) => console.log(format("⚠️", text)),
  raw: (text) => console.log(text),
}

/** An Out that keeps what it is given: each message as printed, in `lines`,
 * the warnings' text, in `warnings`, and all of it as `text`. With `write`,
 * it also writes each message as printed. */
export function captureOut(write?: (text: string) => void): Out & {
  readonly text: string
  lines: string[]
  warnings: string[]
} {
  const lines: string[] = []
  const warnings: string[] = []
  const raw = (text: string) => {
    lines.push(text)
    write?.(text)
  }
  return {
    lines,
    warnings,
    get text() {
      return lines.map((line) => `${line}\n`).join("")
    },
    raw,
    line: (icon, text) => raw(format(icon, text)),
    warn(text) {
      warnings.push(text)
      raw(format("⚠️", text))
    },
  }
}

/** The Ui without a person: every question takes its default */
export const defaultsUi: Ui = {
  interactive: false,
  confirm: async (_message, initial) => initial,
  text: async (_message, initial) => initial,
  async select(message, _choices, { initial } = {}) {
    if (initial !== undefined) return initial
    throw new StrataError("usage", `${message} Pass it as an argument.`)
  },
  spin: (_message, work) => work(),
}

// The log and the questions for a person at a terminal, drawn with Clack.

import { Writable } from "node:stream"

import * as clack from "@clack/prompts"

import { StrataError } from "./model.ts"
import type { Out, Ui } from "./output.ts"
import { matchesSearch } from "./text.ts"

/** Clack's answer, or a "cancelled" error when the person pressed Ctrl+C or
 * Escape */
function answer<T>(value: T): Exclude<T, symbol> {
  if (clack.isCancel(value)) throw new StrataError("cancelled", "Cancelled.")
  return value as Exclude<T, symbol>
}

export function clackOut(): Out & { warnings: string[] } {
  const warnings: string[] = []
  return {
    warnings,
    line: (icon, text) => clack.log.message(text.trim(), { symbol: icon.trim() || " " }),
    warn(text) {
      warnings.push(text)
      clack.log.warn(text.trim())
    },
    raw: (text) => clack.log.message(text),
  }
}

/** The Ui for a person at a terminal. `framed` says whether the command drew
 * an intro, so that its spinners keep Clack's guide line. */
export const clackUi = (framed: () => boolean): Ui => ({
  interactive: true,
  async confirm(message, initial) {
    return answer(await clack.confirm({ message, initialValue: initial }))
  },
  async text(message, initial) {
    return answer(
      await clack.text({
        message,
        initialValue: initial,
        placeholder: initial || undefined,
      }),
    )
  },
  async select(message, choices, { initial, focus } = {}) {
    const options = choices.map((c) => ({ value: c.value, label: c.label, hint: c.hint }))
    // autocomplete's option type is generic over the value; the choices'
    // values are exactly the strings this returns
    const picked = await clack.autocomplete({
      message,
      options: options as never,
      initialValue: focus ?? initial,
      filter: (search, option) =>
        matchesSearch(search, `${option.label ?? ""} ${option.value} ${option.hint ?? ""}`),
    })
    return answer(picked) as (typeof choices)[number]["value"]
  },
  async spin(message, work) {
    const output = frameStream(process.stdout)
    const spinner = clack.spinner({ withGuide: framed(), output })
    spinner.start(message)
    // Registered after the spinner's own exit handler, so what that draws on
    // Ctrl+C still reaches the terminal
    process.on("exit", output.flush)
    try {
      return await work()
    } finally {
      spinner.clear()
      output.flush()
      process.off("exit", output.flush)
    }
  },
})

/** Clack draws each spinner frame as separate writes: back to the start of
 * the line, erase it, then the new text. A terminal that draws between them
 * shows an empty line, so the spinner flickers. This joins the writes made in
 * one turn of the event loop into one, inside a synchronized update (DEC mode
 * 2026), which terminals that support it draw all at once. */
function frameStream(target: NodeJS.WriteStream): Writable & { flush(): void } {
  let pending = ""
  const flush = () => {
    if (pending === "") return
    target.write(`\x1b[?2026h${pending}\x1b[?2026l`)
    pending = ""
  }
  const stream = new Writable({
    decodeStrings: false,
    write(chunk, _encoding, done) {
      if (pending === "") queueMicrotask(flush)
      pending += String(chunk)
      done()
    },
  })
  // Clack wraps the frame to the terminal's width
  Object.defineProperties(stream, {
    columns: { get: () => target.columns },
    rows: { get: () => target.rows },
  })
  return Object.assign(stream, { flush })
}

export const intro = (title: string) => clack.intro(title)
export const outro = (message: string) => clack.outro(message)
export const errorLine = (message: string) => clack.log.error(message)

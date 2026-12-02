import { describe, it } from "vitest"

import { renderView } from "../src/commands/view.ts"
import type { PullRequestStatus, ViewBranch, ViewResult } from "../src/model.ts"

function stack(
  names: string[],
  current?: string,
  status: (i: number) => PullRequestStatus | null = () => null,
): ViewResult {
  const branches = names.map((name, i): ViewBranch => ({
    name,
    commit: "0".repeat(40),
    commits: 1,
    current: name === current,
    needsRestack: false,
    since: { kind: "unchanged" },
    pr: 100 + i,
    status: status(i),
  }))
  return { trunk: "origin/main", branches }
}

const deep = Array.from({ length: 54 }, (_, i) => `someone/feature-part-${i}`)
const dotAt = (line: string) => line.search(/[○●]/)

describe("renderView", () => {
  it("joins each branch to the one below it, two columns right", ({ expect }) => {
    const lines = renderView([stack(["a", "b", "c"], "b")], { color: false, columns: 80 })
    expect(lines).toEqual([
      "    ╭─○ c  #102 · 1 commit",
      "  ╭─● b  #101 · 1 commit  ← you are here",
      "╭─○ a  #100 · 1 commit",
      "◆ origin/main",
    ])
  })

  it("joins a short stack too", ({ expect }) => {
    const lines = renderView([stack(["a"])], { color: false, columns: 80 })
    expect(lines).toEqual(["╭─○ a  #100 · 1 commit", "◆ origin/main"])
  })

  it("starts a deep stack again at the left, so every line fits", ({ expect }) => {
    const lines = renderView([stack(deep, deep[20])], { color: false, columns: 140 })
    for (const line of lines) expect(line.length).toBeLessThan(140)
    const wraps = lines.filter((l) => l.startsWith("╰"))
    expect(wraps.length).toBeGreaterThan(0)
    expect(lines.length).toBe(54 + wraps.length + 1)
    // Top first, every dot is two columns right of the one below it, or
    // the stack starts again under a ╰───╮ row that reaches the dot below
    for (let i = 0; i + 1 < lines.length - 1; i++) {
      if (lines[i].startsWith("╰")) continue
      if (lines[i + 1].startsWith("╰")) {
        expect(dotAt(lines[i])).toBe(2)
        expect(lines[i + 1].indexOf("╮")).toBe(dotAt(lines[i + 2]))
      } else expect(dotAt(lines[i]) - dotAt(lines[i + 1])).toBe(2)
    }
  })

  it("shows a stack flat when there's no room for steps", ({ expect }) => {
    const lines = renderView([stack(deep)], { color: false, columns: 45 })
    expect(lines.slice(0, -1).map(dotAt)).toEqual(deep.map(() => 0))
  })

  it("dims the start every branch name shares", ({ expect }) => {
    const [top] = renderView([stack(["me/wif/a", "me/wif/b", "me/other"])], {
      color: true,
      columns: 80,
    })
    expect(top).toContain("\x1b[2mme/\x1b[22mother")
  })

  it("colors names by review and checks", ({ expect }) => {
    const base = { state: "open", isDraft: false, url: "" } as const
    const statuses: PullRequestStatus[] = [
      { ...base, number: 100, reviewDecision: "approved", checks: "success" },
      { ...base, number: 101, reviewDecision: "approved", checks: "failure" },
      { ...base, number: 102, reviewDecision: "changes_requested", checks: "success" },
      {
        ...base,
        number: 103,
        reviewDecision: "required",
        checks: "success",
        isDraft: true,
      },
    ]
    const lines = renderView([stack(["a", "b", "c", "d"], undefined, (i) => statuses[i])], {
      color: true,
      columns: 120,
    })
    const green = "\x1b[32m"
    const red = "\x1b[31m"
    expect(lines[3]).toContain(`${green}a`)
    expect(lines[2]).toContain(`${red}b`)
    expect(lines[1]).toContain(`${red}c`)
    expect(lines[0]).toContain(" d ")
    expect(lines[0]).not.toContain(`${green}d`)
    expect(lines[0]).not.toContain(`${red}d`)
  })
})

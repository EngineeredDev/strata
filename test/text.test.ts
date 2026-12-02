import { describe, expect, it } from "vitest"
import { repositoryFromRemoteUrl } from "../src/config.ts"
import {
  defaultText,
  descriptionText,
  freeBranchName,
  humanize,
  matchesSearch,
  normalizeText,
  splitHeading,
} from "../src/text.ts"

describe("repositoryFromRemoteUrl", () => {
  it("reads github urls", () => {
    for (const u of [
      "https://github.com/acme/widgets",
      "https://github.com/acme/widgets.git",
      "git@github.com:acme/widgets.git",
      "ssh://git@github.com/acme/widgets",
    ]) {
      expect(repositoryFromRemoteUrl(u), u).toBe("acme/widgets")
    }
    expect(repositoryFromRemoteUrl("git@github.com:a-b/c.d.git")).toBe("a-b/c.d")
  })

  it("rejects other urls", () => {
    for (const u of [
      "work:acme/widgets.git",
      "https://github.example.com/acme/widgets",
      "https://gitlab.com/acme/widgets.git",
      "/tmp/repos/widgets",
      "https://github.com/acme",
    ]) {
      expect(repositoryFromRemoteUrl(u), u).toBeNull()
    }
  })
})

describe("freeBranchName", () => {
  it("keeps a free name", () => {
    expect(freeBranchName(new Set(["other"]), "auth")).toBe("auth")
  })

  it("adds the first free number", () => {
    expect(freeBranchName(new Set(["auth", "auth-2"]), "auth")).toBe("auth-3")
  })
})

describe("descriptionText", () => {
  it("splits a commit message into title and body", () => {
    expect(descriptionText("Add the thing\n\nWhy it matters.\n")).toEqual({
      title: "Add the thing",
      body: "Why it matters.",
    })
  })

  it("has an empty body for a one-line message", () => {
    expect(descriptionText("Fix it\n")).toEqual({ title: "Fix it", body: "" })
  })
})

describe("defaultText", () => {
  it("uses a single commit's message", () => {
    expect(defaultText("auth", ["Add auth\n\nDetails\n"])).toEqual({
      title: "Add auth",
      body: "Details",
    })
  })

  it("names several commits after the branch and lists them", () => {
    expect(defaultText("feature/api-routes", ["Add routes\n", "Test routes\n"])).toEqual({
      title: "Api routes",
      body: "- Add routes\n- Test routes",
    })
  })
})

describe("humanize", () => {
  it("turns a branch name into words", () => {
    expect(humanize("mattd/fix_the-login")).toBe("Fix the login")
  })
})

describe("normalizeText", () => {
  it("drops leading blank lines and trailing whitespace", () => {
    expect(normalizeText(" T ", "\n\r\nbody\r\nmore  \n\n")).toEqual({
      title: "T",
      body: "body\nmore",
    })
  })
})

describe("splitHeading", () => {
  it("takes a leading heading as the title", () => {
    expect(splitHeading("# Title\n\nBody\n")).toEqual({
      heading: "Title",
      body: "\nBody\n",
    })
  })
})

describe("matchesSearch", () => {
  const name = "mattd-tg/wif-credentials-grid-table #9864"
  it("needs every word, in any order and case", () => {
    expect(matchesSearch("cred table", name)).toBe(true)
    expect(matchesSearch("TABLE  cred", name)).toBe(true)
    expect(matchesSearch("9864", name)).toBe(true)
    expect(matchesSearch("cred page", name)).toBe(false)
  })
  it("matches everything when empty", () => {
    expect(matchesSearch("", name)).toBe(true)
    expect(matchesSearch("  ", name)).toBe(true)
  })
})

import { defineConfig } from "tsdown"

export default defineConfig({
  entry: ["strata.ts"],
  outDir: "dist",
  clean: false,
  dts: false,
  outExtensions: () => ({ js: ".js" }),
  // every dependency is a dev dependency bundled in
  deps: { onlyBundle: false },
})

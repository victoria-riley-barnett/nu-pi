import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "pi-nu",
    watch: false,
    globals: true,
    environment: "node",
    passWithNoTests: true,
    // Only outside-fact tests run: each one takes its answer from a real nu,
    // the disk, or a process. A test that restates this repo's source is not
    // kept, and the name makes the claim visible.
    include: ["src/**/*.outside.spec.ts"],
    reporters: ["default"],
  },
});

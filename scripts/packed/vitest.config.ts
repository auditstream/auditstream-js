import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type ViteUserConfig } from "vitest/config";

// Runs the unit and integration suites against the packed tarballs. `scripts/test-packed.mjs`
// installs them in a clean project and sets AUDITSTREAM_PACKED_PROJECT.
const project = process.env.AUDITSTREAM_PACKED_PROJECT;
if (project === undefined) {
  throw new Error("AUDITSTREAM_PACKED_PROJECT is not set; run `pnpm test:packed`");
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const packedRequire = createRequire(join(project, "package.json"));

const PUBLIC_ENTRY = /^@auditstream\/(?:node|prisma|drizzle)(?:\/[\w-]+)?$/;
const SOURCE_IMPORT = /^(?:\.\.\/)+src\/([\w-]+)\.js$/;
const TEST_FILE = /^packages\/(node|prisma|drizzle)\/test\//;
const WORKSPACE_CODE = /^packages\/(?:node|prisma|drizzle)\/(?:src|dist)\//;
// Source files without an entry point of their own that the package root exports.
const ROOT_SOURCES = new Set(["index", "comment"]);

const toRepoPath = (file: string): string =>
  relative(ROOT, file.split("?")[0] ?? file)
    .split(sep)
    .join("/");

function packedEntry(source: string, importer: string | undefined): string | undefined {
  if (PUBLIC_ENTRY.test(source)) {
    return packedRequire.resolve(source);
  }
  const file = SOURCE_IMPORT.exec(source)?.[1];
  const owner = importer === undefined ? undefined : TEST_FILE.exec(toRepoPath(importer))?.[1];
  if (file === undefined || owner === undefined) {
    return undefined;
  }
  const subpath = ROOT_SOURCES.has(file) ? "" : `/${file}`;
  return packedRequire.resolve(`@auditstream/${owner}${subpath}`);
}

const config: ViteUserConfig = defineConfig({
  root: ROOT,
  plugins: [
    {
      name: "auditstream-packed",
      enforce: "pre",
      resolveId(source, importer) {
        return packedEntry(source, importer);
      },
      load(id) {
        if (WORKSPACE_CODE.test(toRepoPath(resolve(id)))) {
          throw new Error(`${id} is workspace code; this run tests the packed tarballs`);
        }
        return undefined;
      },
    },
  ],
  test: {
    include: ["packages/{node,prisma,drizzle}/test/**/*.test.ts"],
    exclude: [
      "**/node_modules/**",
      // They test internals that no entry point exports.
      "packages/node/test/open-token.test.ts",
      "packages/node/test/retag.test.ts",
      "packages/node/test/scope-text.test.ts",
    ],
    // It loads an internal source file twice on purpose.
    testNamePattern: /^(?!.*shares the same AsyncLocalStorage store across duplicated module)/,
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});

export default config;

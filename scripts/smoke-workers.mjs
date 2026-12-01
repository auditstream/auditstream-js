#!/usr/bin/env node
/**
 * Cloudflare Workers smoke tests: bundles packages/<name>/smoke/workers/worker.mjs (which imports
 * the built dist of the packages) and runs it with `workerd test` once per documented
 * configuration. Run `pnpm build` first, or use `pnpm test:workers`.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "tsdown";

const require = createRequire(import.meta.url);
const workerd = require("workerd");

const ROOT = resolve(import.meta.dirname, "..");
const WASM_MODULE = "query_compiler.wasm";

const ALS_FLAG = {
  name: "nodejs_als flag, compatibility date 2024-01-01",
  date: "2024-01-01",
  flags: ["nodejs_als"],
  expectNodeGlobals: false,
};
const NEW_DATE = {
  name: "compatibility date 2026-08-04, no flags",
  date: "2026-08-04",
  flags: [],
  expectNodeGlobals: true,
};

const WORKERS = [
  { package: "node", configurations: [ALS_FLAG, NEW_DATE] },
  { package: "drizzle", configurations: [ALS_FLAG, NEW_DATE] },
  { package: "prisma", configurations: [ALS_FLAG, NEW_DATE], prepare: generatePrismaClient },
];

const packageDir = (name) => resolve(ROOT, "packages", name);

/** Generates the client for workerd and returns the WebAssembly module that it imports. */
function generatePrismaClient() {
  const cwd = packageDir("prisma");
  execFileSync(
    process.execPath,
    [
      join(cwd, "node_modules/prisma/build/index.js"),
      "generate",
      "--config",
      "smoke/workers/prisma.config.ts",
    ],
    { cwd, stdio: ["ignore", "ignore", "inherit"] },
  );
  return join(cwd, "smoke/workers/generated/internal/query_compiler_fast_bg.wasm");
}

/** Imports of WebAssembly modules become an import of the module that `capnpConfig` adds. */
const externalWasm = {
  name: "external-wasm",
  resolveId(source) {
    return /\.wasm(?:\?module)?$/.test(source) ? { id: WASM_MODULE, external: true } : null;
  },
};

function capnpConfig(bundle, wasm, { date, flags, expectNodeGlobals }) {
  const modules = [`(name = "worker", esModule = embed ${JSON.stringify(bundle)})`];
  if (wasm !== undefined) {
    modules.push(
      `(name = ${JSON.stringify(WASM_MODULE)}, wasm = embed ${JSON.stringify(WASM_MODULE)})`,
    );
  }
  return `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (services = [(name = "main", worker = .worker)]);

const worker :Workerd.Worker = (
  modules = [${modules.join(", ")}],
  compatibilityDate = ${JSON.stringify(date)},
  compatibilityFlags = [${flags.map((flag) => JSON.stringify(flag)).join(", ")}],
  bindings = [
    (name = "SELF", service = "main"),
    (name = "EXPECT_NODE_GLOBALS", text = ${JSON.stringify(String(expectNodeGlobals))}),
  ],
);
`;
}

function assertDistBuilt(name) {
  const pkgJson = JSON.parse(readFileSync(join(packageDir(name), "package.json"), "utf8"));
  for (const [subpath, target] of Object.entries(pkgJson.exports ?? {})) {
    const entryRel = typeof target === "string" ? target : target?.default;
    if (!entryRel || !existsSync(resolve(packageDir(name), entryRel))) {
      throw new Error(
        `packages/${name}/dist is missing ${subpath} (${entryRel ?? "unconfigured"}); run \`pnpm build\` first.`,
      );
    }
  }
}

/** Returns the names of the configurations that failed. */
async function run({ package: name, configurations, prepare }, outDir) {
  assertDistBuilt(name);
  const wasm = prepare?.();
  await build({
    cwd: packageDir(name),
    entry: { worker: join(packageDir(name), "smoke/workers/worker.mjs") },
    outDir,
    format: "esm",
    platform: "neutral",
    config: false,
    tsconfig: false,
    dts: false,
    logLevel: "warn",
    plugins: [externalWasm],
    deps: { neverBundle: [/^node:/, WASM_MODULE], alwaysBundle: [/^(?!node:)/] },
    outputOptions: { codeSplitting: false },
  });
  const bundles = readdirSync(outDir).filter((file) => /\.m?js$/.test(file));
  if (bundles.length !== 1 || !/^worker\.m?js$/.test(bundles[0])) {
    throw new Error(`Expected single worker bundle in ${outDir}, found: ${bundles.join(", ")}`);
  }
  if (wasm !== undefined) {
    writeFileSync(join(outDir, WASM_MODULE), readFileSync(wasm));
  }

  const failed = [];
  for (const configuration of configurations) {
    const configPath = join(outDir, "config.capnp");
    writeFileSync(configPath, capnpConfig(bundles[0], wasm, configuration));
    console.log(`\n==> workerd ${workerd.version}: @auditstream/${name}, ${configuration.name}`);
    const { status, signal, error } = spawnSync(workerd.default, ["test", configPath], {
      stdio: "inherit",
      timeout: 60_000,
    });
    if (error !== undefined) {
      throw new Error(`Failed to run workerd: ${error.message}`);
    }
    if (signal === "SIGINT") {
      throw new Error("Interrupted");
    }
    if (status !== 0) {
      failed.push(`@auditstream/${name}: ${configuration.name}${signal ? ` (${signal})` : ""}`);
    }
  }
  return failed;
}

const failed = [];
let total = 0;
for (const worker of WORKERS) {
  const outDir = mkdtempSync(join(tmpdir(), "auditstream-workers-"));
  try {
    failed.push(...(await run(worker, outDir)));
    total += worker.configurations.length;
  } finally {
    rmSync(outDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (failed.length > 0) {
  console.error(`\nCloudflare Workers smoke test failed: ${failed.join("; ")}`);
  process.exit(1);
}
console.log(`\nCloudflare Workers smoke tests passed (${total} configurations).`);

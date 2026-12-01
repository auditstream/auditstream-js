// Packs the public packages, installs the tarballs in a clean project outside the workspace and
// runs the README snippets and the test suites against what was installed. With `--published` it
// installs the versions of the workspace from the registry instead. Run through `pnpm test:packed`
// or `pnpm test:published` (they need a build). Uses TEST_DATABASE_URL like the integration tests.
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES = ["node", "prisma", "drizzle"];
const PUBLISHED = process.argv.includes("--published");
// The registry serves a new version some minutes after the publish.
const REGISTRY_ATTEMPTS = 24;
const REGISTRY_DELAY_MS = 30_000;
// Peer dependencies and type packages of the clean project, at the versions the workspace locks.
const PROJECT_DEPENDENCIES = {
  "@prisma/client": "prisma",
  "@types/express": "node",
  "@types/node": "node",
  "drizzle-orm": "drizzle",
  express: "node",
  hono: "node",
  typescript: "node",
};

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

function run(cmd, args, options = {}) {
  console.log(`\n==> ${cmd} ${args.join(" ")}`);
  execFileSync(cmd, args, { cwd: ROOT, stdio: "inherit", ...options });
}

const workspaceVersion = (name) => readJson(join(ROOT, "packages", name, "package.json")).version;

/** Packs a package into the project and returns the dependency on its tarball. */
function packedDependency(name, project) {
  const destination = join(project, "tarballs", name);
  run("pnpm", ["--filter", `@auditstream/${name}`, "pack", "--pack-destination", destination]);
  const [tarball, ...others] = readdirSync(destination);
  if (tarball === undefined || others.length > 0) {
    throw new Error(`Expected one tarball for @auditstream/${name}`);
  }
  return `file:./tarballs/${name}/${tarball}`;
}

async function install(project) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      run("pnpm", ["install", "--ignore-scripts", "--no-frozen-lockfile"], { cwd: project });
      return;
    } catch (err) {
      if (!PUBLISHED || attempt === REGISTRY_ATTEMPTS) {
        throw err;
      }
      console.log(`Attempt ${attempt} of ${REGISTRY_ATTEMPTS} failed; waiting for the registry`);
      await sleep(REGISTRY_DELAY_MS);
    }
  }
}

// The Prisma suite needs a generated client. Remove it afterwards, unless it was there before.
const GENERATED_CLIENT = join(ROOT, "packages", "prisma", "test", "integration", "generated");
const keepGeneratedClient = existsSync(GENERATED_CLIENT);

const project = mkdtempSync(join(tmpdir(), "auditstream-packed-"));

try {
  const dependencies = {};
  for (const name of PACKAGES) {
    dependencies[`@auditstream/${name}`] = PUBLISHED
      ? workspaceVersion(name)
      : packedDependency(name, project);
  }
  for (const [dependency, owner] of Object.entries(PROJECT_DEPENDENCIES)) {
    const manifest = join(ROOT, "packages", owner, "node_modules", dependency, "package.json");
    dependencies[dependency] = readJson(manifest).version;
  }

  writeFileSync(
    join(project, "package.json"),
    JSON.stringify(
      {
        private: true,
        type: "module",
        packageManager: readJson(join(ROOT, "package.json")).packageManager,
        dependencies,
      },
      null,
      2,
    ),
  );
  // Peer conflicts between the packages fail the installation. Same age rule as the workspace.
  writeFileSync(
    join(project, "pnpm-workspace.yaml"),
    [
      "nodeLinker: hoisted",
      "autoInstallPeers: false",
      "strictPeerDependencies: true",
      "minimumReleaseAge: 1440",
      "minimumReleaseAgeExclude:",
      '  - "@auditstream/*"',
      "",
    ].join("\n"),
  );
  await install(project);

  const installedPackages = join(project, "node_modules", "@auditstream");
  for (const name of PACKAGES) {
    const expected = workspaceVersion(name);
    const { version } = readJson(join(installedPackages, name, "package.json"));
    if (version !== expected) {
      throw new Error(`Installed @auditstream/${name}@${version}, expected ${expected}`);
    }
  }

  run("node", ["scripts/check-readme-snippets.mjs"], {
    env: { ...process.env, AUDITSTREAM_PACKAGES_DIR: installedPackages },
  });

  // Call patterns of earlier releases that must keep compiling.
  copyFileSync(
    join(ROOT, "scripts", "packed", "existing-callers.ts"),
    join(project, "existing-callers.ts"),
  );
  run(
    "pnpm",
    [
      "exec",
      "tsc",
      "--noEmit",
      "--strict",
      "--skipLibCheck",
      "--target",
      "ES2023",
      "--module",
      "NodeNext",
      "--types",
      "node",
      "existing-callers.ts",
    ],
    { cwd: project },
  );

  run("pnpm", [
    "--filter",
    "@auditstream/prisma",
    "exec",
    "prisma",
    "generate",
    "--config",
    "test/integration/prisma.config.ts",
  ]);
  run("pnpm", ["exec", "vitest", "run", "--config", "scripts/packed/vitest.config.ts"], {
    env: { ...process.env, AUDITSTREAM_PACKED_PROJECT: project },
  });
} finally {
  rmSync(project, { recursive: true, force: true });
  if (!keepGeneratedClient) {
    rmSync(GENERATED_CLIENT, { recursive: true, force: true });
  }
}

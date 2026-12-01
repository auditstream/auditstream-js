// Keeps the SQL that the engine generated for the tests and examples equal to one released CLI.
//
//   node scripts/engine-fixtures.mjs           compare the files with the hashes in engine.json,
//                                              and the READMEs with its version
//   node scripts/engine-fixtures.mjs --write   regenerate the files and engine.json
//
// --write needs AUDITSTREAM_BIN (the released CLI), psql, and DATABASE_URL (a superuser of a
// disposable PostgreSQL server; the script creates and drops one database per file).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST = join(ROOT, "engine.json");

const KIT = ["--table", "public.invoice", "--table", "public.line_item"];
const KIT_EXCLUDED = [...KIT, "--exclude", "public.invoice.password_hash"];

/**
 * `migrations` is copied to `target`, where the CLI looks for it, without `file`. `setup` is the
 * migration that creates the audited tables.
 */
const FIXTURES = [
  {
    file: "packages/drizzle/test/fixtures/engine/v045/migrations/0001_auditstream.sql",
    format: "drizzle",
    migrations: "packages/drizzle/test/fixtures/engine/v045/migrations",
    target: "drizzle",
    setup: "0000_init_tables.sql",
    init: KIT_EXCLUDED,
  },
  {
    file: "packages/drizzle/test/fixtures/engine/v1/migrations/20261124120000_auditstream/migration.sql",
    format: "drizzle",
    migrations: "packages/drizzle/test/fixtures/engine/v1/migrations",
    target: "drizzle",
    setup: "20260101000000_init_tables/migration.sql",
    init: KIT_EXCLUDED,
  },
  {
    file: "packages/prisma/test/fixtures/engine/prisma/migrations/20261124120000_auditstream/migration.sql",
    format: "prisma",
    migrations: "packages/prisma/test/fixtures/engine/prisma/migrations",
    target: "prisma/migrations",
    setup: "20260101000000_init_tables/migration.sql",
    init: KIT_EXCLUDED,
  },
  {
    file: "packages/node/test/integration/fixtures/engine.sql",
    format: "sql",
    setupSql: () => captureSchema("kit-t1-t9"),
    init: KIT_EXCLUDED,
  },
  {
    // The tables of every case in conformance/capture/edge-tables.json.
    file: "packages/node/test/integration/fixtures/engine-edge.sql",
    format: "sql",
    setupSql: () => captureSchema("edge-tables"),
    init: ["document", "ledger", "move_log", "project", "scratch_log", "shipment", "task"].flatMap(
      (table) => ["--table", `public.${table}`],
    ),
  },
  {
    file: "examples/hono-drizzle/drizzle/0001_auditstream.sql",
    format: "drizzle",
    migrations: "examples/hono-drizzle/drizzle",
    target: "drizzle",
    setup: "0000_init_tables.sql",
    init: KIT,
  },
  {
    file: "examples/next-prisma/prisma/migrations/20261124120000_auditstream/migration.sql",
    format: "prisma",
    migrations: "examples/next-prisma/prisma/migrations",
    target: "prisma/migrations",
    setup: "20260101000000_init_tables/migration.sql",
    init: ["--table", "public.invoice"],
  },
];

/** Their support tables name the version. */
const READMES = [
  "README.md",
  ...["node", "prisma", "drizzle"].map((p) => `packages/${p}/README.md`),
];

/** The `CREATE` statements of all cases of a conformance file, without repetitions. */
function captureSchema(name) {
  const path = join(ROOT, "conformance", "capture", `${name}.json`);
  const { cases } = JSON.parse(readFileSync(path, "utf8"));
  const statements = cases.flatMap(({ input }) => input.schema_sql.split(/;\s*(?:\n|$)/));
  return `${[...new Set(statements.filter(Boolean))].join(";\n")};`;
}

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

const sqlFiles = (dir) =>
  readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".sql"));

function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`--write needs ${name}`);
  }
  return value;
}

function write() {
  const cli = requireEnv("AUDITSTREAM_BIN");
  const admin = requireEnv("DATABASE_URL");
  const database = "auditstream_engine_fixtures";
  const url = new URL(admin);
  url.pathname = `/${database}`;
  const psql = (target, sql) =>
    execFileSync("psql", [target, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-f", "-"], {
      input: sql,
      stdio: ["pipe", "ignore", "inherit"],
    });

  const version = execFileSync(cli, ["--version"], { encoding: "utf8" }).trim().split(" ").at(-1);
  psql(
    admin,
    "DO $$ BEGIN CREATE ROLE app_user LOGIN; EXCEPTION WHEN duplicate_object THEN END $$",
  );

  const files = {};
  for (const fixture of FIXTURES) {
    const work = mkdtempSync(join(tmpdir(), "auditstream-engine-"));
    try {
      psql(admin, `DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
      psql(admin, `CREATE DATABASE ${database}`);
      let setupSql = fixture.setupSql?.();
      if (fixture.migrations) {
        const target = join(work, fixture.target);
        mkdirSync(dirname(target), { recursive: true });
        cpSync(join(ROOT, fixture.migrations), target, { recursive: true });
        // As it was before `init`: without the generated file, and without its journal entry.
        const generated = fixture.file.slice(fixture.migrations.length + 1);
        rmSync(join(target, generated.split("/")[0]), { recursive: true, force: true });
        const journal = join(target, "meta", "_journal.json");
        try {
          const parsed = JSON.parse(readFileSync(journal, "utf8"));
          parsed.entries = parsed.entries.filter((entry) => !entry.tag.endsWith("_auditstream"));
          writeFileSync(journal, JSON.stringify(parsed, null, 2));
        } catch (error) {
          if (error.code !== "ENOENT") {
            throw error;
          }
        }
        setupSql = readFileSync(join(target, fixture.setup), "utf8");
      }
      psql(url.href, setupSql);
      const before = new Set(sqlFiles(work));
      execFileSync(
        cli,
        ["init", "--migrations", fixture.format, ...fixture.init, "--app-role", "app_user"],
        { cwd: work, env: { ...process.env, DATABASE_URL: url.href }, stdio: "ignore" },
      );
      const created = sqlFiles(work).filter((file) => !before.has(file));
      if (created.length !== 1) {
        throw new Error(`${fixture.file}: init wrote ${created.length} files`);
      }
      const sql = readFileSync(join(work, created[0]), "utf8");
      writeFileSync(join(ROOT, fixture.file), sql);
      files[fixture.file] = sha256(sql);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
  psql(admin, `DROP DATABASE ${database} WITH (FORCE)`);
  writeFileSync(MANIFEST, `${JSON.stringify({ version, files }, null, 2)}\n`);
  console.log(`Wrote ${FIXTURES.length} files with auditstream ${version}`);
}

function check() {
  const manifest = JSON.parse(readFileSync(MANIFEST, "utf8"));
  const errors = [];
  for (const { file } of FIXTURES) {
    if (manifest.files[file] !== sha256(readFileSync(join(ROOT, file), "utf8"))) {
      errors.push(`${file} is not the output of auditstream ${manifest.version}`);
    }
  }
  for (const readme of READMES) {
    if (
      !readFileSync(join(ROOT, readme), "utf8").includes(`(tested with \`${manifest.version}\`)`)
    ) {
      errors.push(`${readme} does not say "tested with \`${manifest.version}\`"`);
    }
  }
  if (Object.keys(manifest.files).length !== FIXTURES.length) {
    errors.push("engine.json and the list in scripts/engine-fixtures.mjs differ");
  }
  if (errors.length > 0) {
    console.error(`✖ ${errors.join("\n✖ ")}`);
    process.exit(1);
  }
  console.log(`✓ ${FIXTURES.length} files generated by auditstream ${manifest.version}`);
}

if (process.argv.includes("--write")) {
  write();
} else {
  check();
}

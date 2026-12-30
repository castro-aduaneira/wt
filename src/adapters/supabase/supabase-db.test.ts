import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildPgDumpDataOnlyArgs,
  buildPgRestoreDataOnlyArgs,
  buildPsqlFileArgs,
  buildTruncatePublicTablesArgs,
  buildTruncatePublicTablesSql,
  parseDatabaseConnectionParts,
  pipeCommandToFile,
} from "./supabase-db.js";

const input = {
  containerName: "supabase_db_wt_project",
  databaseName: "postgres",
  username: "postgres",
  password: "postgres",
};

describe("supabase db primitives", () => {
  it("parses DB_URL into docker command connection parts", () => {
    expect(parseDatabaseConnectionParts("postgresql://user%40x:p%40ss@127.0.0.1:41102/appdb")).toEqual({
      databaseName: "appdb",
      username: "user@x",
      password: "p@ss",
    });
  });

  it("builds data-only public pg_dump args", () => {
    expect(buildPgDumpDataOnlyArgs(input)).toEqual([
      "exec",
      "-e",
      "PGPASSWORD=postgres",
      "supabase_db_wt_project",
      "pg_dump",
      "-h",
      "localhost",
      "-U",
      "postgres",
      "-d",
      "postgres",
      "-Fc",
      "--data-only",
      "--schema=public",
      "--no-owner",
      "--no-privileges",
    ]);
  });

  it("builds data-only public pg_restore args", () => {
    expect(buildPgRestoreDataOnlyArgs(input)).toEqual([
      "exec",
      "-i",
      "-e",
      "PGPASSWORD=postgres",
      "supabase_db_wt_project",
      "pg_restore",
      "-h",
      "localhost",
      "-U",
      "postgres",
      "-d",
      "postgres",
      "--data-only",
      "--schema=public",
      "--no-owner",
      "--no-privileges",
    ]);
  });

  it("builds psql args for applying seed.sql with ON_ERROR_STOP", () => {
    expect(buildPsqlFileArgs(input)).toEqual([
      "exec",
      "-i",
      "-e",
      "PGPASSWORD=postgres",
      "supabase_db_wt_project",
      "psql",
      "-h",
      "localhost",
      "-U",
      "postgres",
      "-d",
      "postgres",
      "-v",
      "ON_ERROR_STOP=1",
    ]);
  });

  it("builds truncate public tables args", () => {
    const args = buildTruncatePublicTablesArgs(input);

    expect(args.slice(0, 13)).toEqual([
      "exec",
      "-e",
      "PGPASSWORD=postgres",
      "supabase_db_wt_project",
      "psql",
      "-h",
      "localhost",
      "-U",
      "postgres",
      "-d",
      "postgres",
      "-v",
      "ON_ERROR_STOP=1",
    ]);
    expect(args[13]).toBe("-c");
    expect(args[14]).toBe(buildTruncatePublicTablesSql());
  });

  it("keeps truncate operation public-only and restart identity cascade", () => {
    const sql = buildTruncatePublicTablesSql();

    expect(sql).toContain("where schemaname = 'public'");
    expect(sql).toContain("truncate table %I.%I restart identity cascade");
  });
});

describe("pipeCommandToFile", () => {
  let dir: string;
  let outputPath: string;

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), "wt-dump-"));
    outputPath = path.join(dir, "staging.dump");
    await fsp.writeFile(outputPath, "previous dump");
  });

  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });

  async function expectPreviousDumpOnly(): Promise<void> {
    expect(await fsp.readFile(outputPath, "utf8")).toBe("previous dump");
    expect(await fsp.readdir(dir)).toEqual(["staging.dump"]);
  }

  it("keeps the previous file when the command fails after partial output", async () => {
    await expect(
      pipeCommandToFile({
        outputPath,
        command: process.execPath,
        args: ["-e", 'process.stdout.write("partial", () => process.exit(3))'],
        cwd: dir,
      }),
    ).rejects.toThrow("Command exited with code 3");

    await expectPreviousDumpOnly();
  });

  it("replaces the previous file with the complete output on success", async () => {
    const size = 8 * 1024 * 1024;
    // The writer outlives the command, so all output arrives after its "exit" event.
    const writer = `process.stdout.write(Buffer.alloc(${size}, "x"))`;
    const command = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(writer)}], { stdio: ["ignore", "inherit", "inherit"] }).unref()`;

    await pipeCommandToFile({
      outputPath,
      command: process.execPath,
      args: ["-e", command],
      cwd: dir,
    });

    const written = await fsp.readFile(outputPath);
    expect(written.equals(Buffer.alloc(size, "x"))).toBe(true);
    expect(await fsp.readdir(dir)).toEqual(["staging.dump"]);
  });

  it("keeps the previous file when the command cannot be spawned", async () => {
    await expect(
      pipeCommandToFile({
        outputPath,
        command: path.join(dir, "missing-binary"),
        args: [],
        cwd: dir,
      }),
    ).rejects.toMatchObject({ code: "ENOENT" });

    await expectPreviousDumpOnly();
  });
});

// Unit-test runner: bundles test/*.test.ts with the build's esbuild (the sources use
// bundler-style ".js" imports of .ts files, which plain Node cannot resolve) and runs the
// output under Node's built-in test runner. No extra dependencies.
import { build } from "esbuild";
import { readdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";

const outdir = "dist/test";
rmSync(outdir, { recursive: true, force: true });
const entryPoints = readdirSync("test")
  .filter((f) => f.endsWith(".test.ts"))
  .map((f) => `test/${f}`);

await build({
  entryPoints,
  outdir,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  outExtension: { ".js": ".mjs" },
  banner: { js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" },
  logLevel: "warning",
});

const files = entryPoints.map((e) => `${outdir}/${e.slice("test/".length, -".ts".length)}.mjs`);
const res = spawnSync(process.execPath, ["--test", ...files], {
  stdio: "inherit",
  env: {
    ...process.env,
    // Never let a test reach a real table or pool, and keep "today" independent of the host.
    TABLE_NAME: "test-table",
    USER_POOL_ID: "us-east-1_test",
    AWS_REGION: "us-east-1",
    AWS_ACCESS_KEY_ID: "test",
    AWS_SECRET_ACCESS_KEY: "test",
    PROPERTY_TZ: "",
  },
});
process.exit(res.status ?? 1);

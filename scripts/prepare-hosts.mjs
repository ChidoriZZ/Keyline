import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const target = process.env.TAURI_ENV_TARGET_TRIPLE
  || execFileSync("rustc", ["--print", "host-tuple"], { encoding: "utf8" }).trim();
if (!target.endsWith("-apple-darwin")) process.exit(0);

const extension = join(root, "../Keyline-Hosts");
execFileSync("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: extension, stdio: "inherit" });
execFileSync("npm", ["run", "build"], { cwd: extension, stdio: "inherit" });

const binaries = join(root, "src-tauri/binaries");
const native = join(root, "src-tauri/hosts-helper");
mkdirSync(binaries, { recursive: true });
const work = mkdtempSync(join(binaries, ".prepare-hosts-"));
const dev = process.env.KEYLINE_HOSTS_DEV === "1";
const hostId = dev ? "dev.keyline.launcher.dev" : "dev.keyline.launcher";
const arches = {
  "aarch64-apple-darwin": ["arm64"],
  "x86_64-apple-darwin": ["x86_64"],
  "universal-apple-darwin": ["arm64", "x86_64"],
}[target];
if (!arches) throw new Error(`不支持的 Hosts 助手架构：${target}`);

function assets(directory) {
  return readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) return assets(path);
      if (entry.isFile()) return [path];
      throw new Error(`Hosts 扩展资源类型不受支持：${path}`);
    });
}

try {
  const compiled = arches.map((arch) => {
    const result = join(work, `writer-${arch}`);
    execFileSync("xcrun", [
      "clang", "-arch", arch, "-mmacosx-version-min=13.0", "-fobjc-arc", "-O2",
      `-DKEYLINE_HOSTS_HOST_BUNDLE_ID=@"${hostId}"`,
      ...["main.m", "ipc.m", "hosts_store.m"].map((name) => join(native, name)),
      "-framework", "Foundation", "-framework", "Security", "-o", result,
    ], { stdio: "inherit" });
    const triple = arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";
    const staged = join(binaries, `keyline-hosts-writer-${triple}`);
    renameSync(result, staged);
    return staged;
  });
  if (compiled.length > 1) {
    const output = join(work, "universal-writer");
    execFileSync("xcrun", ["lipo", "-create", ...compiled, "-output", output], { stdio: "inherit" });
    renameSync(output, join(binaries, `keyline-hosts-writer-${target}`));
  }
  const launchDaemon = join(binaries, dev ? "hosts-dev" : "hosts-release");
  mkdirSync(launchDaemon, { recursive: true });
  writeFileSync(join(launchDaemon, "keyline-hosts-writer.plist"),
    readFileSync(join(native, "writer.plist.in"), "utf8").replaceAll("@HOST_BUNDLE_ID@", hostId));

  // Keep privileged view code in the signed binary, even if a user-writable
  // installation record or an unrelated extension's files are later modified.
  const dist = join(extension, "dist");
  const entries = assets(dist).map((path) =>
    `  (${JSON.stringify(relative(dist, path))}, include_bytes!(${JSON.stringify(path)})),`);
  writeFileSync(join(work, "hosts-extension.rs"), `&[\n${entries.join("\n")}\n]\n`);
  renameSync(join(work, "hosts-extension.rs"), join(binaries, "hosts-extension.rs"));
} finally {
  rmSync(work, { recursive: true, force: true });
}

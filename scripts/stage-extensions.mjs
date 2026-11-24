import { cp, lstat, mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../src-tauri/", import.meta.url));
const output = join(root, "staged-extensions");
const sources = process.argv.slice(2);

if (!sources.length) {
  throw new Error("用法：npm run stage:extensions -- <包含 keyline-extension.json 的构建输出目录> […]");
}

const work = await mkdtemp(join(root, ".staged-extensions-"));
const next = join(work, "next");
const previous = join(work, "previous");
const ids = new Set();
let cleanup = true;

try {
  await mkdir(next);
  for (const argument of sources) {
    const source = resolve(argument);
    const metadata = await lstat(source);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new Error(`构建输出必须是目录：${source}`);
    }
    const manifestPath = join(source, "keyline-extension.json");
    if (!(await lstat(manifestPath)).isFile()) {
      throw new Error(`清单必须是文件：${manifestPath}`);
    }
    const { schemaVersion, id } = JSON.parse(await readFile(manifestPath, "utf8"));
    if (schemaVersion !== 2 || typeof id !== "string" || id.length > 100 || !/^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/.test(id)) {
      throw new Error(`扩展需要 schemaVersion 2 和有效的 ID：${source}`);
    }
    if (ids.has(id)) throw new Error(`重复的扩展 ID：${id}`);
    ids.add(id);
    await cp(source, join(next, id), {
      recursive: true,
      async filter(path) {
        const file = await lstat(path);
        if (file.isSymbolicLink() || (!file.isFile() && !file.isDirectory())) {
          throw new Error(`扩展包只支持普通文件和目录：${path}`);
        }
        return true;
      },
    });
  }

  let hasPrevious = false;
  try {
    await rename(output, previous);
    hasPrevious = true;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  try {
    await rename(next, output);
  } catch (error) {
    if (hasPrevious) {
      try {
        await rename(previous, output);
      } catch (restoreError) {
        cleanup = false;
        throw new AggregateError([error, restoreError], `原扩展保留在 ${previous}`);
      }
    }
    throw error;
  }
  console.log(`已准备 ${ids.size} 个扩展：${output}`);
} finally {
  if (cleanup) await rm(work, { recursive: true, force: true });
}

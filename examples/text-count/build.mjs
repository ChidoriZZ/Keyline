import { copyFile, mkdir } from "node:fs/promises";
const dist = new URL("./dist/", import.meta.url);
await mkdir(dist, { recursive: true });
for (const asset of ["index.html", "keyline-extension.json", "matcher.js", "view.css", "view.js"]) {
  await copyFile(new URL(asset, import.meta.url), new URL(asset, dist));
}
await copyFile(new URL("../../packages/sdk/index.js", import.meta.url), new URL("sdk.js", dist));

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { test } = require("node:test");
const { buildSync } = require("esbuild");

function buildRunner(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "keyline-raycast-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runner = path.join(root, "runner.cjs");
  buildSync({
    entryPoints: [path.resolve(__dirname, "runner.cjs")],
    bundle: true,
    platform: "node",
    target: "node22",
    outfile: runner,
    define: { "process.env.NODE_ENV": '"production"' },
  });
  return { root, runner };
}

function startWorker(t, { root, runner }, source) {
  const worker = spawn(process.execPath, [
    "--jitless", "--permission", "--preserve-symlinks-main",
    `--allow-fs-read=${runner}`, `--allow-fs-read=${source}`, runner,
  ], { cwd: root, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  const closed = once(worker, "close");
  const lines = createInterface({ input: worker.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const timeout = setTimeout(() => worker.kill(), 8000);
  t.after(async () => { worker.kill(); await closed; clearTimeout(timeout); });
  return {
    async send(input) {
      worker.stdin.write(`${JSON.stringify(input)}\n`);
      const { value, done } = await lines.next();
      assert.equal(done, false, "extension worker returned no response");
      return JSON.parse(value);
    },
    async close() {
      worker.stdin.end();
      assert.deepEqual(await closed, [0, null]);
      clearTimeout(timeout);
    },
  };
}

async function runOnce(t, paths, input) {
  const worker = startWorker(t, paths, input.source);
  const result = await worker.send(input);
  await worker.close();
  return result;
}

const uuidSource = path.resolve(__dirname, "../examples/uuid-generator/src");

test("original UUID Generator copies and preserves history across worker processes", async (t) => {
  const paths = buildRunner(t);
  const preferences = { upperCaseLetters: false, defaultAction: "copy" };
  const run = (storage, args = {}) => runOnce(t, paths, {
    source: uuidSource, entry: "generate.tsx", mode: "no-view", preferences, storage, arguments: args,
  });
  const v4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

  const first = await run({});
  assert.ifError(first.error);
  assert.match(first.clipboard, v4);
  assert.match(first.message, /Copied/);
  const second = await run(first.storage, { numberOfUUIDsToGenerate: "2" });
  assert.ifError(second.error);
  const copied = second.clipboard.split("\r\n");
  assert.equal(copied.length, 2);
  for (const uuid of copied) assert.match(uuid, v4);
  const history = JSON.parse(second.storage.uuidHistory);
  assert.equal(history.length, 3);
  assert.deepEqual(new Set(history.map(({ uuid }) => uuid)), new Set([...copied, first.clipboard]));

  const invalid = await run(second.storage, { numberOfUUIDsToGenerate: "abc" });
  assert.match(invalid.error, /Invalid number/);
  assert.equal(invalid.clipboard, undefined);
  assert.equal(invalid.storage, undefined);
});

test("unmodified View History renders, copies, deletes, confirms clearing, and reloads stored state", async (t) => {
  const paths = buildRunner(t);
  const entries = [
    { uuid: "3e95d30d-5c1b-45e9-983f-839c9ee34001", type: "uuidV4", timestamp: "2026-11-17T10:00:00.000Z" },
    { uuid: "3e95d30d-5c1b-45e9-983f-839c9ee34002", type: "uuidV4", timestamp: "2026-11-17T11:00:00.000Z" },
    { uuid: "3e95d30d-5c1b-45e9-983f-839c9ee34003", type: "uuidV4", timestamp: "2026-11-17T12:00:00.000Z" },
  ];
  const request = (storage) => ({
    source: uuidSource, entry: "viewHistory.tsx", mode: "view", arguments: {},
    preferences: { defaultAction: "copy" }, storage,
  });
  const worker = startWorker(t, paths, uuidSource);
  const act = async (item, title, confirmed) => {
    const result = await worker.send({ action: { item, title, confirmed } });
    assert.ifError(result.error);
    return result;
  };
  const original = { uuidHistory: JSON.stringify(entries) };
  const view = await worker.send(request(original));
  assert.ifError(view.error);
  assert.deepEqual(view.view.items.map(({ title }) => title), entries.map(({ uuid }) => uuid).reverse());
  assert.equal(view.view.items[0].accessories[1].date, entries[2].timestamp);
  assert.deepEqual(view.view.items[0].actions.map(({ title }) => title), [
    "Copy to Clipboard", "Copy All UUIDs", "Delete Entry", "Clear History",
  ]);
  const copied = await act(entries[1].uuid, "Copy to Clipboard");
  assert.equal(copied.clipboard, entries[1].uuid);
  assert.equal(copied.storage, undefined);
  const copiedAll = await act(entries[1].uuid, "Copy All UUIDs");
  assert.equal(copiedAll.clipboard, entries.map(({ uuid }) => uuid).reverse().join("\r\n"));
  const deleted = await act(entries[1].uuid, "Delete Entry");
  assert.equal(deleted.clipboard, undefined);
  assert.deepEqual(JSON.parse(deleted.storage.uuidHistory), [entries[0], entries[2]]);
  // The original action sets its live hook state directly. A fresh mount sorts it newest first.
  assert.deepEqual(deleted.view.items.map(({ title }) => title), [entries[0].uuid, entries[2].uuid]);
  const confirmation = await act(entries[2].uuid, "Clear History");
  assert.equal(confirmation.confirmation.title, "Clear History");
  assert.equal(confirmation.storage, undefined);
  assert.equal(confirmation.view.items.length, 2);
  const cleared = await act(entries[2].uuid, "Clear History", true);
  assert.deepEqual(cleared.storage, {});
  assert.deepEqual(cleared.view.items, []);
  await worker.close();

  const reopened = await runOnce(t, paths, request(deleted.storage));
  assert.deepEqual(reopened.view.items.map(({ title }) => title), [entries[2].uuid, entries[0].uuid]);
  assert.deepEqual((await runOnce(t, paths, request(cleared.storage))).view.items, []);
});

test("context reaches no-view commands and a live view keeps hook state across actions", async (t) => {
  const paths = buildRunner(t);
  const { root } = paths;
  fs.writeFileSync(path.join(root, "observe.cjs"), `
    const { Clipboard } = require("@raycast/api");
    module.exports = (props) => Clipboard.copy(JSON.stringify(props));
  `);
  fs.writeFileSync(path.join(root, "panel.tsx"), `
    import { Action, ActionPanel, List } from "@raycast/api";
    import { useState } from "react";
    export default function Panel({ arguments: args, launchContext }) {
      const [count, setCount] = useState(0);
      return <List><List.Item id="selection" title={args.text} subtitle={launchContext.appName + ' ' + count}
        actions={<ActionPanel>
          <Action title="Increment" onAction={() => setCount(count + 1)} />
          <Action.CopyToClipboard title="Copy selection" content={launchContext.selectedText} />
        </ActionPanel>}
      /></List>;
    }
  `);
  const base = { source: root, entry: "observe.cjs", mode: "no-view", arguments: { text: "Selected text" }, preferences: {}, storage: {} };
  const launchContext = { appName: "Notes", appId: "com.apple.Notes", role: "AXTextArea", region: "text", selectedText: "Selected text" };
  assert.deepEqual(JSON.parse((await runOnce(t, paths, base)).clipboard), { arguments: base.arguments });
  const contextual = await runOnce(t, paths, { ...base, launchContext });
  assert.deepEqual(JSON.parse(contextual.clipboard), { arguments: base.arguments, launchContext });
  const worker = startWorker(t, paths, root);
  const initial = await worker.send({ ...base, entry: "panel.tsx", mode: "view", launchContext });
  assert.ifError(initial.error);
  assert.equal(initial.view.items[0].title, "Selected text");
  assert.equal(initial.view.items[0].subtitle, "Notes 0");
  const changed = await worker.send({ action: { item: "selection", title: "Increment" } });
  assert.ifError(changed.error);
  assert.equal(changed.view.items[0].subtitle, "Notes 1");
  const copied = await worker.send({ action: { item: "selection", title: "Copy selection" } });
  assert.ifError(copied.error);
  assert.equal(copied.clipboard, "Selected text");
  assert.equal(copied.view.items[0].subtitle, "Notes 1");
  await worker.close();
});

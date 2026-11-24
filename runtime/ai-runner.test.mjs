import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const runner = fileURLToPath(new URL("../src-tauri/runtime-dist/ai-runner.cjs", import.meta.url));
const prompt = "Summarize the two following bullet points.\n\n- Design was approved.\n- Testing starts Thursday.";
const system = "Keep the original formatting. Return only the summary.";
const key = "local-test-key";
const flags = ["--jitless", "--permission", `--allow-fs-read=${runner}`, runner];
const env = process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {};

function textInput(port, basePath, apiKey) {
  return {
    provider: "compatible", model: "mock-model",
    baseUrl: `http://127.0.0.1:${port}/${basePath}`, apiKey, system, prompt,
  };
}

function runWorker(port, basePath, apiKey) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, flags, { timeout: 5_000, env }, (error, stdout) => {
      if (error) return reject(error);
      try {
        resolve(JSON.parse(stdout));
      } catch (failure) {
        reject(failure);
      }
    });
    child.stdin.end(JSON.stringify(textInput(port, basePath, apiKey)));
  });
}

function startService(test) {
  const child = spawn(process.execPath, [...flags, "--service"], { env, stdio: ["pipe", "pipe", "ignore"] });
  test.after(() => child.kill());
  return child;
}

function writeServiceRequest(child, id, input) {
  child.stdin.write(JSON.stringify({ id, method: "ai.generateText", input }) + "\n");
}

test("bundled AI SDK generates text through an OpenAI-compatible endpoint", async (test) => {
  const calls = [];
  const text = "The design was approved. Testing starts on Thursday.";
  const server = createServer(async (request, response) => {
    let data = "";
    for await (const chunk of request) data += chunk;
    calls.push({ url: request.url, auth: request.headers.authorization, body: JSON.parse(data) });
    if (request.url === "/reject/chat/completions") {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Sensitive provider diagnostic" } }));
      return;
    }
    if (request.url === "/redirect/chat/completions") {
      response.writeHead(307, { location: "/forward/chat/completions" }).end();
      return;
    }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({
      id: "local", object: "chat.completion", created: 1710000000, model: "mock-model",
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 30, completion_tokens: 16, total_tokens: 46 },
    }));
  });
  server.listen(0, "127.0.0.1");
  test.after(() => server.close());
  await once(server, "listening");
  const { port } = server.address();

  assert.deepEqual(await runWorker(port, "v1", key), { text });
  assert.equal(calls[0].url, "/v1/chat/completions");
  assert.equal(calls[0].auth, `Bearer ${key}`);
  assert.equal(calls[0].body.model, "mock-model");
  assert.deepEqual(calls[0].body.messages, [
    { role: "system", content: system },
    { role: "user", content: prompt },
  ]);

  assert.deepEqual(await runWorker(port, "v1", null), { text });
  assert.equal(calls[1].auth, undefined);
  assert.deepEqual(await runWorker(port, "reject", key), { error: "authentication" });
  assert.deepEqual(await runWorker(port, "redirect", key), { error: "network" });
  assert.equal(calls.length, 4);

  const child = startService(test);
  const lines = createInterface({ input: child.stdout });
  const closed = once(child, "close");
  async function call(id, input) {
    const nextLine = once(lines, "line", { signal: AbortSignal.timeout(5_000) });
    writeServiceRequest(child, id, input);
    const [line] = await nextLine;
    return JSON.parse(line);
  }
  const input = textInput(port, "v1", key);
  assert.deepEqual(await call(1, input), { id: 1, result: { text } });
  assert.deepEqual(await call(2, textInput(port, "reject", key)), { id: 2, result: { error: "authentication" } });
  assert.deepEqual(await call(3, { ...input, prompt: "   " }), { id: 3, result: { error: "request" } });
  assert.deepEqual(await call(4, { ...input, system: "x".repeat(8_001) }), { id: 4, result: { error: "request" } });
  assert.deepEqual(await call(5, { ...input, system: "", apiKey: null }), { id: 5, result: { text } });
  assert.deepEqual(calls.slice(4).map(({ auth }) => auth), [`Bearer ${key}`, `Bearer ${key}`, undefined]);
  assert.deepEqual(calls.at(-1).body.messages, [{ role: "user", content: prompt }]);
  child.stdin.end();
  assert.deepEqual(await closed, [0, null]);
});

test("service exits on host EOF while a provider request is pending", { timeout: 5_000 }, async (test) => {
  const server = createServer();
  test.after(() => {
    server.close();
    server.closeAllConnections();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  const child = startService(test);
  const closed = once(child, "close");
  const requestStarted = once(server, "request");
  writeServiceRequest(child, 1, textInput(server.address().port, "v1", key));
  await requestStarted;
  child.stdin.end();
  assert.deepEqual(await closed, [0, null]);
});

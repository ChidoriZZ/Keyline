import { generateText } from "ai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { createGoogle } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { Readable } from "node:stream";
import fetch, { FormData, Headers, Request, Response } from "node-fetch";

// Node's built-in fetch uses a WebAssembly HTTP parser that is disabled by --jitless.
Object.assign(globalThis, { fetch, FormData, Headers, Request, Response });

const maxTextLength = 8_000;

async function fetchProvider(input, init) {
  // Never send credentials or text to a destination chosen by an HTTP redirect.
  const response = await fetch(input, { ...init, redirect: "error", size: 262_144 });
  // The AI SDK accepts a Web stream, while node-fetch exposes a Node stream.
  if (response.body) Object.defineProperty(response, "body", { value: Readable.toWeb(response.body) });
  return response;
}

function selectModel({ provider, apiKey, model, baseUrl }) {
  const options = {
    apiKey: apiKey ?? undefined,
    fetch: fetchProvider,
  };
  switch (provider) {
    case "openai":
      return createOpenAI(options).chat(model);
    case "anthropic":
      return createAnthropic(options)(model);
    case "google":
      return createGoogle(options)(model);
    case "deepseek":
      return createDeepSeek(options)(model);
    case "compatible":
      return createOpenAICompatible({ ...options, name: "custom", baseURL: baseUrl }).chatModel(model);
    default:
      throw new Error("Invalid provider");
  }
}

function errorCode(error, timedOut) {
  if (timedOut) return "timeout";
  const status = error?.statusCode;
  if (status === 401 || status === 403) return "authentication";
  if (status === 429) return "quota";
  if (status === 404) return "model";
  if (status >= 400 && status < 500) return "request";
  return "network";
}

async function generate(input) {
  const { system, prompt } = input ?? {};
  if (
    typeof prompt !== "string" || !prompt.trim() || prompt.length > maxTextLength ||
    (system !== undefined && (typeof system !== "string" || system.length > maxTextLength))
  ) {
    return { error: "request" };
  }

  const timeout = AbortSignal.timeout(35_000);
  try {
    const result = await generateText({
      model: selectModel(input),
      system: system || undefined,
      prompt,
      maxOutputTokens: 8192,
      maxRetries: 0,
      abortSignal: timeout,
      providerOptions: input.provider === "openai" ? { openai: { store: false } } : undefined,
    });
    const text = result.text.trim();
    return text && result.finishReason !== "length" ? { text } : { error: "request" };
  } catch (error) {
    return { error: errorCode(error, timeout.aborted) };
  }
}

async function run() {
  try {
    let source = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) {
      source += chunk;
      if (source.length > 64_000) throw new Error("Invalid request");
    }
    process.stdout.write(JSON.stringify(await generate(JSON.parse(source))));
  } catch {
    process.stdout.write(JSON.stringify({ error: "request" }));
  }
}

function runService() {
  const maxRequest = 65_536;
  const maxResponse = 262_144;
  let pending = Buffer.alloc(0);
  let handling = false;

  function handleBufferedRequest() {
    if (handling) return;
    const newline = pending.indexOf(0x0a);
    if (newline < 0) return;

    let request;
    try {
      request = JSON.parse(pending.subarray(0, newline).toString("utf8"));
    } catch {
      process.exit(1);
    }
    if (!Number.isSafeInteger(request?.id) || request.id < 0) process.exit(1);
    pending = newline + 1 === pending.length ? Buffer.alloc(0) : pending.subarray(newline + 1);
    handling = true;

    const response = request.method === "ai.generateText"
      ? generate(request.input).then((result) => ({ id: request.id, result }))
      : Promise.resolve({ id: request.id, error: "unsupported_method" });
    void response.then((value) => {
      let line = JSON.stringify(value) + "\n";
      if (Buffer.byteLength(line) > maxResponse) {
        line = JSON.stringify({ id: request.id, error: "response_too_large" }) + "\n";
      }
      process.stdout.write(line, (error) => {
        if (error) process.exit(1);
        handling = false;
        handleBufferedRequest();
      });
    }, () => process.exit(1));
  }

  // The host closing the pipe also terminates a request in progress.
  process.stdin.once("end", () => process.exit(pending.length ? 1 : 0));
  process.stdin.on("error", () => process.exit(1));
  process.stdout.on("error", () => process.exit(1));
  process.stdin.on("data", (chunk) => {
    if (pending.length + chunk.length > maxRequest) process.exit(1);
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    handleBufferedRequest();
  });
}

if (process.argv.includes("--service")) runService();
else void run();

import variant from "@jitl/quickjs-singlefile-mjs-release-sync";
import { newQuickJSWASMModuleFromVariant, shouldInterruptAfterDeadline } from "quickjs-emscripten-core";

const inputLimit = 2 * 1024 * 1024;
const outputLimit = 512 * 1024;

async function readInput() {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > inputLimit) throw new Error("Input limit exceeded");
    chunks.push(chunk);
  }
  const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (typeof input.source !== "string" || !input.arguments || Array.isArray(input.arguments)
    || typeof input.arguments !== "object") throw new TypeError("Invalid input");
  return input;
}

function evaluate(quickjs, { source, arguments: args }) {
  const runtime = quickjs.newRuntime();
  runtime.setMemoryLimit(32 * 1024 * 1024);
  runtime.setMaxStackSize(512 * 1024);
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + 2_500));
  const vm = runtime.newContext();
  const handles = [];
  const keep = (handle) => {
    handles.push(handle);
    return handle;
  };
  try {
    // Only strings cross between Node and the interpreter. Capture the guest's
    // original JSON functions before loading the extension.
    const invoke = keep(vm.unwrapResult(vm.evalCode(`(() => {
      const parse = JSON.parse;
      const stringify = JSON.stringify;
      return (tool, value) => stringify(tool(parse(value)));
    })()`, "keyline-agent-api.js")));
    const loaded = vm.unwrapResult(vm.evalCode(source, "extension-tool.js", { type: "global" }));
    loaded.dispose();
    const tool = keep(vm.getProp(vm.global, "keylineAgentTool"));
    if (vm.typeof(tool) !== "function") throw new TypeError("Missing tool function");
    const input = keep(vm.newString(JSON.stringify(args)));
    const output = keep(vm.unwrapResult(vm.callFunction(invoke, vm.undefined, tool, input)));
    if (vm.typeof(output) !== "string") throw new TypeError("Invalid tool result");
    return vm.getString(output);
  } finally {
    for (const handle of handles.reverse()) handle.dispose();
    vm.dispose();
    runtime.dispose();
  }
}

try {
  const input = await readInput();
  const quickjs = await newQuickJSWASMModuleFromVariant(variant);
  const output = evaluate(quickjs, input);
  const envelope = '{"result":' + output + "}";
  if (Buffer.byteLength(envelope) > outputLimit) {
    process.stdout.write(JSON.stringify({ error: "扩展工具输出过大。" }));
  } else {
    process.stdout.write(envelope);
  }
} catch {
  process.stdout.write(JSON.stringify({ error: "扩展工具无法完成执行。" }));
}

const fs = require("node:fs");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { compileFunction } = require("node:vm");
const ts = require("typescript");
const { List, Action, ActionPanel, openList } = require("./list-renderer.cjs");

const packages = new Map([
  ["react", require("react")],
  ["react/jsx-runtime", require("react/jsx-runtime")],
  ["react/jsx-dev-runtime", require("react/jsx-dev-runtime")],
  ["uuid", require("uuid")],
  ["ulidx", require("ulidx")],
  ["typeid-js", require("typeid-js")],
]);
const builtins = new Map([
  ["assert", require("node:assert")],
  ["buffer", require("node:buffer")],
  ["crypto", require("node:crypto")],
  ["path", path],
  ["url", require("node:url")],
  ["util", require("node:util")],
]);
const sourceExtensions = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json"];

function findSource(root, requested) {
  const extension = path.extname(requested);
  const candidates = [requested];
  if (!extension) {
    for (const suffix of sourceExtensions) {
      candidates.push(requested + suffix, path.join(requested, "index" + suffix));
    }
  } else if (extension === ".js" || extension === ".mjs" || extension === ".cjs") {
    const stem = requested.slice(0, -extension.length);
    candidates.push(stem + ".ts", stem + ".tsx");
  }
  for (const candidate of candidates) {
    const relative = path.relative(root, candidate);
    if (relative.startsWith(".." + path.sep) || relative === ".." || path.isAbsolute(relative)) continue;
    if (!sourceExtensions.includes(path.extname(candidate))) continue;
    if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
  }
  throw new Error(`找不到扩展模块：${path.basename(requested)}`);
}

function moduleLoader(root, api) {
  const cache = new Map();
  function load(requested) {
    const file = findSource(root, requested);
    if (cache.has(file)) return cache.get(file).exports;
    const source = fs.readFileSync(file, "utf8");
    if (file.endsWith(".json")) return JSON.parse(source);

    const transpiled = ts.transpileModule(source, {
      fileName: file,
      reportDiagnostics: true,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
        jsx: ts.JsxEmit.ReactJSX,
      },
    });
    const error = transpiled.diagnostics?.find(({ category }) => category === ts.DiagnosticCategory.Error);
    if (error) {
      throw new Error(`无法编译 ${path.basename(file)}：${ts.flattenDiagnosticMessageText(error.messageText, " ")}`);
    }

    const module = { exports: {} };
    cache.set(file, module);
    const factory = compileFunction(transpiled.outputText, ["exports", "require", "module", "__filename", "__dirname"], {
      filename: file,
    });
    const resolve = (name) => {
      if (name === "@raycast/api") return api;
      if (name.startsWith("./") || name.startsWith("../")) return load(path.resolve(path.dirname(file), name));
      if (packages.has(name)) return packages.get(name);
      const builtin = name.replace(/^node:/, "");
      if (builtins.has(builtin)) return builtins.get(builtin);
      throw new Error(`Keyline 暂未支持依赖 ${name}。`);
    };
    factory(module.exports, resolve, module, file, path.dirname(file));
    return module.exports;
  }
  return load;
}

function buildApi(request) {
  const storage = new Map(Object.entries(request.storage));
  const Style = Object.freeze({ Success: "success", Failure: "failure", Animated: "animated" });
  let result;
  let action;
  let acceptConfirmation;
  let pendingConfirmation;
  let changed = false;
  let toast;
  let hud;
  const snapshot = () => Object.fromEntries(storage);
  const api = {
    List, Action, ActionPanel,
    Icon: Object.freeze({ Trash: "trash", Tag: "tag", Clock: "clock", Clipboard: "clipboard" }),
    async confirmAlert(options) {
      if (acceptConfirmation) {
        acceptConfirmation = false;
        await options.primaryAction?.onAction?.();
        return true;
      }
      pendingConfirmation = action;
      result.confirmation = {
        title: options.title,
        message: options.message,
        primaryTitle: options.primaryAction?.title || "确认",
      };
      return false;
    },
    Clipboard: {
      async copy(content) {
        const text = typeof content === "string" ? content : content?.text;
        if (typeof text !== "string") throw new Error("Keyline 暂支持复制纯文本。");
        result.clipboard = text;
      },
      async paste() { throw new Error("Keyline 暂未支持向前台应用自动粘贴，可使用复制。"); },
    },
    LocalStorage: {
      async getItem(key) { return storage.get(key); },
      async setItem(key, value) {
        if (!["string", "number", "boolean"].includes(typeof value)) throw new TypeError("LocalStorage requires a string, number or boolean.");
        storage.set(key, value);
        changed = true;
      },
      async removeItem(key) {
        storage.delete(key);
        changed = true;
      },
      async clear() {
        storage.clear();
        changed = true;
      },
      async allItems() { return snapshot(); },
    },
    getPreferenceValues() { return { ...request.preferences }; },
    showHUD: async (title) => { hud = String(title); },
    Toast: { Style },
    async showToast(options, title, message) {
      toast = typeof options === "string" ? { style: options, title, message } : { ...options };
      toast.hide = async () => {};
      return toast;
    },
  };
  return {
    api: new Proxy(api, {
      get(target, name, receiver) {
        if (typeof name === "string" && name !== "__esModule" && !Object.hasOwn(target, name)) {
          throw new Error(`Keyline 暂未实现 @raycast/api 的 ${name}。`);
        }
        return Reflect.get(target, name, receiver);
      },
    }),
    begin(nextAction) {
      if (nextAction?.confirmed && (!pendingConfirmation
        || pendingConfirmation.item !== nextAction.item || pendingConfirmation.title !== nextAction.title)) {
        throw new Error("此确认已失效，请重新发起操作。");
      }
      pendingConfirmation = undefined;
      acceptConfirmation = nextAction?.confirmed === true;
      action = nextAction;
      result = {};
      toast = undefined;
      hud = undefined;
      return result;
    },
    finish() {
      const toastText = [toast?.title, toast?.message].filter(Boolean).join(" ");
      if (toast?.style === Style.Failure) throw new Error(toastText || "扩展报告运行失败。");
      if (changed) result.storage = snapshot();
      changed = false;
      result.message = hud || toastText || (request.mode === "view" ? undefined : "扩展命令已完成");
    },
  };
}

function openCommand(request) {
  const root = path.resolve(request.source);
  const state = buildApi(request);
  const result = state.begin();
  const load = moduleLoader(root, state.api);
  const module = load(path.resolve(root, request.entry));
  const command = typeof module === "function" ? module : module.default;
  if (typeof command !== "function") throw new Error("扩展命令没有默认函数入口。");
  const props = { arguments: request.arguments };
  if (request.launchContext) props.launchContext = request.launchContext;
  const view = request.mode === "view" ? openList(command, props, state.api) : undefined;
  return {
    async start() {
      if (view) result.view = await view.snapshot();
      else await command(props);
      state.finish();
      return result;
    },
    async act(action) {
      if (!view || !action) throw new Error("扩展运行时没有对应的视图操作。");
      const result = state.begin(action);
      await view.act(action);
      result.view = await view.snapshot();
      state.finish();
      return result;
    },
    dispose: () => view?.dispose(),
  };
}

async function main() {
  const write = process.stdout.write.bind(process.stdout);
  // Extension logging must not interfere with the host protocol.
  process.stdout.write = process.stderr.write.bind(process.stderr);
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  let running = false;
  // Pipe closure also stops commands that are awaiting work if the host was killed.
  process.stdin.once("end", () => { if (running) process.exit(0); });
  let command;
  try {
    for await (const line of lines) {
      if (process.stdin.readableEnded) return;
      running = true;
      let result;
      try {
        const input = JSON.parse(line);
        if (command) result = await command.act(input.action);
        else {
          command = openCommand(input);
          result = await command.start();
        }
      } catch (error) {
        result = { error: error instanceof Error ? error.message : String(error) };
      }
      await new Promise((resolve, reject) => {
        write(`${JSON.stringify(result)}\n`, (error) => error ? reject(error) : resolve());
      });
      running = false;
      if (result.error) return;
    }
  } finally {
    command?.dispose();
  }
}

if (require.main === module) {
  main().then(() => process.exit(0), () => process.exit(1));
}

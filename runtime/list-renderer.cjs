const React = require("react");
const Reconciler = require("react-reconciler");

const hostContext = {};
function remove(parent, child) {
  const index = parent.children.indexOf(child);
  if (index !== -1) parent.children.splice(index, 1);
}
function append(parent, child) {
  remove(parent, child);
  parent.children.push(child);
}
function insert(parent, child, before) {
  remove(parent, child);
  parent.children.splice(parent.children.indexOf(before), 0, child);
}

function createListRenderer() {
  let updatePriority = 0;
  let version = 0;
  let failure;
  const renderer = Reconciler({
    rendererVersion: "0.3.0",
    rendererPackageName: "keyline-raycast-list",
    isPrimaryRenderer: true,
    supportsMutation: true,
    supportsPersistence: false,
    supportsHydration: false,
    getRootHostContext: () => hostContext,
    getChildHostContext: () => hostContext,
    getPublicInstance: (instance) => instance,
    prepareForCommit: () => null,
    resetAfterCommit: () => { version++; },
    createInstance: (type, props) => {
      if (!["list", "item", "actions", "action-section", "action", "empty"].includes(type)) {
        throw new Error(`Keyline 暂未支持视图组件 ${type}。`);
      }
      return { type, props, children: [] };
    },
    createTextInstance: (text) => ({ type: "text", text, children: [] }),
    appendInitialChild: append,
    appendChild: append,
    appendChildToContainer: append,
    insertBefore: insert,
    insertInContainerBefore: insert,
    removeChild: remove,
    removeChildFromContainer: remove,
    clearContainer: (container) => { container.children = []; },
    finalizeInitialChildren: () => false,
    shouldSetTextContent: () => false,
    commitUpdate: (instance, _type, _oldProps, newProps) => { instance.props = newProps; },
    commitTextUpdate: (instance, _oldText, newText) => { instance.text = newText; },
    scheduleTimeout: setTimeout,
    cancelTimeout: clearTimeout,
    noTimeout: -1,
    supportsMicrotasks: true,
    scheduleMicrotask: queueMicrotask,
    getCurrentUpdatePriority: () => updatePriority,
    setCurrentUpdatePriority: (priority) => { updatePriority = priority; },
    resolveUpdatePriority: () => updatePriority || 32,
    maySuspendCommit: () => false,
    maySuspendCommitOnUpdate: () => false,
    maySuspendCommitInSyncRender: () => false,
    preloadInstance: () => true,
    detachDeletedInstance: () => {},
  });

  const container = { children: [] };
  const onError = (error) => { failure = error; };
  const root = renderer.createContainer(container, 1, null, false, null, "", onError, onError, onError);
  let mounted = true;
  return {
    render(Component, props) {
      renderer.flushSyncFromReconciler(() => renderer.updateContainer(React.createElement(Component, props), root, null, null));
    },
    async settle() {
      // Resolve hook effects and their promise continuations before exporting a list snapshot.
      let stablePasses = 0;
      for (let pass = 0; pass < 32; pass++) {
        const previous = version;
        renderer.flushPassiveEffects();
        await new Promise(setImmediate);
        renderer.flushSyncWork();
        if (failure) throw failure;
        stablePasses = previous === version ? stablePasses + 1 : 0;
        if (stablePasses >= 3) return;
      }
      throw new Error("扩展视图持续更新，无法生成列表。");
    },
    list() {
      if (failure) throw failure;
      const list = container.children[0];
      if (container.children.length !== 1 || list?.type !== "list") throw new Error("Keyline 目前支持 List 类型的扩展视图。");
      if (list.props.onSearchTextChange || list.props.searchBarAccessory || list.props.pagination || list.props.isShowingDetail) {
        throw new Error("此列表使用了尚未支持的搜索、详情或分页 API。");
      }
      return list;
    },
    dispose() {
      if (mounted) {
        renderer.flushSyncFromReconciler(() => renderer.updateContainer(null, root, null, null));
        renderer.flushPassiveEffects();
        mounted = false;
      }
    },
  };
}

const List = (props) => React.createElement("list", props, props.children);
List.Item = (props) => React.createElement("item", props, props.actions);
List.EmptyView = (props) => React.createElement("empty", props);
const ActionPanel = (props) => React.createElement("actions", props, props.children);
ActionPanel.Section = (props) => React.createElement("action-section", props, props.children);
const Action = (props) => React.createElement("action", props);
Action.Style = Object.freeze({ Regular: "regular", Destructive: "destructive" });
Action.CopyToClipboard = (props) => React.createElement("action", {
  ...props,
  title: props.title || "Copy to Clipboard",
  copyContent: props.content,
});

function descendants(node, type) {
  return node.children.flatMap((child) => child.type === type ? [child] : descendants(child, type));
}
function itemId(item) {
  return String(item.props.id ?? item.props.title);
}
function text(value) {
  return typeof value === "string" ? value : value?.value ?? "";
}
function listSnapshot(list) {
  const items = descendants(list, "item").map((item) => ({
    id: itemId(item),
    title: text(item.props.title),
    subtitle: text(item.props.subtitle),
    keywords: item.props.keywords ?? [],
    accessories: (item.props.accessories ?? []).map((accessory) => ({
      text: text(accessory.text) || text(accessory.tag),
      date: accessory.date instanceof Date ? accessory.date.toISOString() : undefined,
      tooltip: accessory.tooltip,
    })),
    actions: descendants(item, "action").map(({ props }) => ({
      title: props.title,
      style: props.style,
      shortcut: props.shortcut,
    })),
  }));
  const empty = descendants(list, "empty")[0];
  return {
    type: "list",
    items,
    filtering: list.props.filtering !== false,
    placeholder: list.props.searchBarPlaceholder || "搜索历史…",
    emptyTitle: empty?.props.title || "暂无记录",
  };
}

function openList(Component, props, api) {
  const renderer = createListRenderer();
  renderer.render(Component, props);
  return {
    async act(request) {
      const list = renderer.list();
      const item = descendants(list, "item").find((item) => itemId(item) === request.item);
      const action = item && descendants(item, "action").find(({ props }) => props.title === request.title);
      if (!action) throw new Error("记录或操作已经变化，请重新打开列表。");
      if (Object.hasOwn(action.props, "copyContent")) {
        await api.Clipboard.copy(action.props.copyContent);
        await api.showHUD("已复制到剪贴板");
      } else if (typeof action.props.onAction === "function") {
        await action.props.onAction();
      } else {
        throw new Error("扩展操作缺少处理函数。");
      }
    },
    async snapshot() {
      await renderer.settle();
      return listSnapshot(renderer.list());
    },
    dispose: renderer.dispose,
  };
}

module.exports = { List, Action, ActionPanel, openList };

registerMatcher((request) => {
  const text = request.kind === "context"
    ? request.input.selectedText
    : request.input.query.match(/^(?:统计|stats)\s+([\s\S]+)/i)?.[1];
  if (!text?.trim() || text.length > 16000) return [];
  const length = Array.from(text).length;
  return [{
    id: "count",
    title: request.kind === "context" ? "统计所选文字" : `${length} 个字符`,
    detail: "按 Unicode 字符计数",
    enterLabel: "查看统计",
    action: { kind: "open", state: { text, length, note: "" } },
  }];
});

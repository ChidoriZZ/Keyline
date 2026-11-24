export function getClipboardImage(clipboardData: DataTransfer): File | undefined {
  const file = Array.from(clipboardData.files).find(({ type }) => type.startsWith("image/"));
  if (file) return file;

  for (const item of Array.from(clipboardData.items)) {
    if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
    const image = item.getAsFile();
    if (image) return image;
  }
}

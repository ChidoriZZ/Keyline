import { keyline } from "./sdk.js";

const count = document.querySelector("#count");
const note = document.querySelector("#note");
const save = document.querySelector("#save");
const status = document.querySelector("#status");
const { state } = await keyline.ready();
const data = { ...state };
count.textContent = `${data.length} 个字符`;
note.value = data.note ?? "";
save.disabled = Boolean(data.recordId);
if (data.recordId) status.textContent = "已保存";

let saving;
keyline.navigation.onCapture(async () => {
  await saving;
  return { ...data, note: note.value };
});

save.addEventListener("click", () => {
  save.disabled = true;
  saving = keyline.records.create({
    text: data.text, length: data.length, note: note.value,
  }, []).then((recordId) => {
    data.recordId = recordId;
    status.textContent = "已保存";
  }, () => {
    save.disabled = false;
    status.textContent = "保存失败，请重试";
  });
});

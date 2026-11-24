use serde::Deserialize;
use serde_json::Value;
#[cfg(target_os = "macos")]
use tauri::Manager;
use tauri::WebviewWindow;

pub(super) const ID: &str = "keyline.hosts";

#[cfg(target_os = "macos")]
static ASSETS: &[(&str, &[u8])] = include!(concat!(env!("OUT_DIR"), "/hosts-extension.rs"));

#[cfg(not(target_os = "macos"))]
static ASSETS: &[(&str, &[u8])] = &[];

pub(super) fn assets() -> &'static [(&'static str, &'static [u8])] {
    ASSETS
}

pub(super) fn asset(path: &str) -> Option<&'static [u8]> {
    ASSETS
        .iter()
        .find(|(name, _)| *name == path)
        .map(|(_, bytes)| *bytes)
}

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "camelCase", deny_unknown_fields)]
pub enum HostsRequest {
    Status,
    RequestAuthorization,
    OpenSettings,
    Apply { expected: String, content: String },
    Restore { expected: String },
}

#[tauri::command]
pub async fn extension_hosts(
    window: WebviewWindow,
    extension_id: String,
    request: HostsRequest,
) -> Result<Value, String> {
    if window.label() != "launcher" || extension_id != ID || ASSETS.is_empty() {
        return Err("此窗口或扩展无法访问系统 hosts。".into());
    }
    #[cfg(target_os = "macos")]
    return super::extension_job(window.app_handle().clone(), move |app| {
        super::check_tool_capability(app, ID, super::ToolCapability::HostsManage)?;
        native::perform(app, request)
    })
    .await;

    #[cfg(not(target_os = "macos"))]
    {
        let _ = request;
        Err("当前系统不支持 Hosts 扩展。".into())
    }
}

pub(super) fn unregister(app: &tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    native::unregister(app)?;
    #[cfg(not(target_os = "macos"))]
    let _ = app;
    Ok(())
}

#[cfg(target_os = "macos")]
#[path = "../../hosts-helper/unprivileged.rs"]
mod unprivileged;

#[cfg(target_os = "macos")]
mod native {
    use std::ffi::{c_char, CStr, CString};

    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use serde::{Deserialize, Serialize};
    use serde_json::{json, Value};
    use tauri::AppHandle;

    use super::{unprivileged, HostsRequest};

    extern "C" {
        fn keyline_hosts_service(action: *const c_char) -> *mut c_char;
        fn keyline_hosts_writer(
            request: *const c_char,
            host_bundle_id: *const c_char,
        ) -> *mut c_char;
    }

    #[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
    #[serde(rename_all = "camelCase")]
    enum Authorization {
        Enabled,
        RequiresApproval,
        Unregistered,
        Unavailable,
    }

    #[derive(Deserialize)]
    struct ServiceReply {
        authorization: Option<Authorization>,
        error: Option<String>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct WriterReply {
        ok: bool,
        content: Option<String>,
        can_restore: Option<Value>,
        message: Option<String>,
    }

    fn decoded<T: serde::de::DeserializeOwned>(pointer: *mut c_char) -> Result<T, String> {
        if pointer.is_null() {
            return Err("Hosts 助手没有返回数据。".into());
        }
        // The native bridge returns a newly allocated, NUL-terminated JSON reply.
        unsafe {
            let result = serde_json::from_slice(CStr::from_ptr(pointer).to_bytes());
            libc::free(pointer.cast());
            result.map_err(|_| "Hosts 助手返回的数据无效。".into())
        }
    }

    fn service(action: &CStr) -> Result<Authorization, String> {
        let reply: ServiceReply = decoded(unsafe { keyline_hosts_service(action.as_ptr()) })?;
        if let Some(error) = reply.error {
            return Err(error);
        }
        reply
            .authorization
            .ok_or_else(|| "无法读取 macOS 授权状态。".into())
    }

    fn writer(app: &AppHandle, request: Value) -> Result<(String, bool), String> {
        let request = CString::new(request.to_string()).map_err(|error| error.to_string())?;
        let bundle_id =
            CString::new(app.config().identifier.as_str()).map_err(|error| error.to_string())?;
        let reply: WriterReply =
            decoded(unsafe { keyline_hosts_writer(request.as_ptr(), bundle_id.as_ptr()) })?;
        if !reply.ok {
            return Err(reply
                .message
                .unwrap_or_else(|| "Hosts 助手未能完成操作。".into()));
        }
        let content = reply.content.ok_or("Hosts 助手没有返回回读内容。")?;
        if content.len() > unprivileged::MAX_BYTES {
            return Err("Hosts 助手读取的文件超出大小限制。".into());
        }
        let can_restore = match reply.can_restore {
            Some(Value::Bool(value)) => value,
            // A daemon from an older app may still be running during an update.
            Some(Value::Number(value)) if value.as_u64() == Some(1) => true,
            Some(Value::Number(value)) if value.as_u64() == Some(0) => false,
            _ => return Err("Hosts 助手没有返回有效的恢复状态。".into()),
        };
        Ok((content, can_restore))
    }

    fn status(authorization: Authorization, (content, can_restore): (String, bool)) -> Value {
        json!({ "authorization": authorization, "content": content, "canRestore": can_restore })
    }

    fn read(app: &AppHandle, authorization: Authorization) -> Result<Value, String> {
        if authorization == Authorization::Enabled {
            match writer(app, json!({"action": "read"})) {
                Ok(snapshot) => return Ok(status(authorization, snapshot)),
                Err(error) => {
                    let mut snapshot =
                        status(service(c"status")?, (unprivileged::read_hosts()?, false));
                    if snapshot["authorization"] == "enabled" {
                        snapshot["writerError"] = Value::String(error);
                    }
                    return Ok(snapshot);
                }
            }
        }
        Ok(status(authorization, (unprivileged::read_hosts()?, false)))
    }

    fn validate_text(text: &str) -> Result<(), String> {
        if text.len() > unprivileged::MAX_BYTES || text.contains('\0') {
            return Err("Hosts 文本包含不支持的内容或超出大小限制。".into());
        }
        Ok(())
    }

    fn write(app: &AppHandle, request: Value) -> Result<Value, String> {
        let authorization = service(c"status")?;
        if authorization != Authorization::Enabled {
            return Err("请先在 macOS 系统设置中授权 Keyline Hosts 助手。".into());
        }
        Ok(status(authorization, writer(app, request)?))
    }

    pub(super) fn perform(app: &AppHandle, request: HostsRequest) -> Result<Value, String> {
        match request {
            HostsRequest::Status => read(app, service(c"status")?),
            HostsRequest::RequestAuthorization => read(app, service(c"register")?),
            HostsRequest::OpenSettings => {
                app.run_on_main_thread(|| {
                    let _ = service(c"openSettings");
                })
                .map_err(|error| error.to_string())?;
                Ok(Value::Null)
            }
            HostsRequest::Apply { expected, content } => {
                validate_text(&expected)?;
                validate_text(&content)?;
                write(
                    app,
                    json!({
                        "action": "apply",
                        "expectedBase64": STANDARD.encode(expected),
                        "contentBase64": STANDARD.encode(content),
                    }),
                )
            }
            HostsRequest::Restore { expected } => {
                validate_text(&expected)?;
                write(
                    app,
                    json!({"action": "restore", "expectedBase64": STANDARD.encode(expected)}),
                )
            }
        }
    }

    pub(super) fn unregister(_app: &AppHandle) -> Result<(), String> {
        service(c"unregister").map(|_| ())
    }
}

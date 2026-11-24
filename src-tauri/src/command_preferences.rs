use std::{
    cmp::Reverse,
    collections::HashSet,
    path::Path,
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager, WebviewWindow};

use crate::extensions::{data_path, read_json, save_json};

const FILENAME: &str = "context-preferences.json";
const FILE_LIMIT: u64 = 256 * 1024;
const MAX_ENTRIES: usize = 512;
const MAX_SCOPES: usize = 4;
const MAX_COUNT: u32 = 64;
const DAY: u64 = 24 * 60 * 60 * 1000;
const HALF_LIFE: u64 = 21 * DAY;
const MAX_AGE: u64 = 120 * DAY;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CommandPreference {
    scope: String,
    command_id: String,
    weight: f64,
    deliberate: u32,
    updated_at: u64,
}

#[derive(Default)]
pub(crate) struct CommandPreferenceStore(Mutex<Option<Vec<CommandPreference>>>);

fn is_fingerprint(value: &str) -> bool {
    value.len() == 16
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn is_scope(value: &str) -> bool {
    value == "global"
        || value.split_once(':').is_some_and(|(prefix, hash)| {
            matches!(prefix, "app" | "choices" | "input" | "results") && is_fingerprint(hash)
        })
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn retain_recent(entries: &mut Vec<CommandPreference>, now: u64) {
    entries.retain(|entry| now.saturating_sub(entry.updated_at) < MAX_AGE);
    entries.sort_by_key(|entry| Reverse(entry.updated_at));
    entries.truncate(MAX_ENTRIES);
}

fn load(path: &Path, now: u64) -> Vec<CommandPreference> {
    let mut entries = read_json::<Vec<CommandPreference>>(path, FILE_LIMIT).unwrap_or_default();
    entries.retain_mut(|entry| {
        entry.updated_at = entry.updated_at.min(now);
        is_scope(&entry.scope)
            && is_fingerprint(&entry.command_id)
            && (0.0..=f64::from(MAX_COUNT)).contains(&entry.weight)
            && entry.deliberate <= MAX_COUNT
    });
    entries.sort_by_key(|entry| Reverse(entry.updated_at));
    let mut keys = HashSet::new();
    entries.retain(|entry| keys.insert((entry.scope.clone(), entry.command_id.clone())));
    retain_recent(&mut entries, now);
    entries
}

impl CommandPreferenceStore {
    fn snapshot(&self, path: &Path, now: u64) -> Result<Vec<CommandPreference>, String> {
        let mut cache = self.0.lock().map_err(|error| error.to_string())?;
        let entries = cache.get_or_insert_with(|| load(path, now));
        retain_recent(entries, now);
        Ok(entries.clone())
    }

    fn record(
        &self,
        path: &Path,
        scopes: Vec<String>,
        command_id: String,
        deliberate: bool,
        now: u64,
    ) -> Result<(), String> {
        if scopes.is_empty()
            || scopes.len() > MAX_SCOPES
            || !scopes.iter().all(|scope| is_scope(scope))
            || !is_fingerprint(&command_id)
        {
            return Err("命令偏好标识无效。".into());
        }

        let mut cache = self.0.lock().map_err(|error| error.to_string())?;
        let mut entries = cache.get_or_insert_with(|| load(path, now)).clone();
        retain_recent(&mut entries, now);
        let credit = if deliberate { 1.0 } else { 0.25 };
        for scope in scopes.into_iter().collect::<HashSet<_>>() {
            let matching = entries
                .iter_mut()
                .find(|entry| entry.scope == scope && entry.command_id == command_id);
            if let Some(entry) = matching {
                let age = now.saturating_sub(entry.updated_at) as f64;
                let weight = entry.weight * 0.5_f64.powf(age / HALF_LIFE as f64);
                entry.weight = (weight + credit).min(f64::from(MAX_COUNT));
                entry.deliberate = (entry.deliberate + u32::from(deliberate)).min(MAX_COUNT);
                entry.updated_at = now;
            } else {
                entries.push(CommandPreference {
                    scope,
                    command_id: command_id.clone(),
                    weight: credit,
                    deliberate: u32::from(deliberate),
                    updated_at: now,
                });
            }
        }
        retain_recent(&mut entries, now);
        save_json(path, &entries, FILE_LIMIT)?;
        *cache = Some(entries);
        Ok(())
    }
}

#[tauri::command]
pub(crate) async fn command_preferences_snapshot(
    window: WebviewWindow,
) -> Result<Vec<CommandPreference>, String> {
    if !matches!(window.label(), "context" | "launcher") {
        return Err("此窗口无法读取命令偏好。".into());
    }
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let path = data_path(&app, FILENAME)?;
        app.state::<CommandPreferenceStore>()
            .snapshot(&path, now_ms())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn record_command_preference(
    window: WebviewWindow,
    scopes: Vec<String>,
    command_id: String,
    deliberate: bool,
) -> Result<(), String> {
    let other_window = match window.label() {
        "context" => "launcher",
        "launcher" => "context",
        _ => return Err("此窗口无法记录命令偏好。".into()),
    };
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let path = data_path(&app, FILENAME)?;
        app.state::<CommandPreferenceStore>().record(
            &path,
            scopes,
            command_id,
            deliberate,
            now_ms(),
        )
    })
    .await
    .map_err(|error| error.to_string())??;
    let _ = window.app_handle().emit_to(other_window, "command-preferences-changed", ());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const COMMAND_ID: &str = "0123456789abcdef";

    #[test]
    fn persists_deliberate_count_and_decays_weight_only_when_updating() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join(FILENAME);
        let store = CommandPreferenceStore::default();
        let scopes = vec!["global".to_owned(); 2];
        store
            .record(&path, scopes.clone(), COMMAND_ID.into(), true, DAY)
            .unwrap();
        let store = CommandPreferenceStore::default();
        let entries = store.snapshot(&path, DAY + HALF_LIFE).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].weight, 1.0);
        assert_eq!(entries[0].updated_at, DAY);

        store
            .record(&path, scopes, COMMAND_ID.into(), false, DAY + HALF_LIFE)
            .unwrap();
        let entries = store.snapshot(&path, DAY + HALF_LIFE).unwrap();
        assert_eq!(entries[0].weight, 0.75);
        assert_eq!(entries[0].deliberate, 1);
        assert!(store
            .snapshot(&path, DAY + HALF_LIFE + MAX_AGE)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn replaces_corrupt_data_and_rejects_non_opaque_identifiers() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join(FILENAME);
        std::fs::write(&path, "{\"broken\":").unwrap();
        let store = CommandPreferenceStore::default();
        assert!(store.snapshot(&path, DAY).unwrap().is_empty());
        assert!(store
            .record(
                &path,
                vec!["global".into()],
                "user selection".into(),
                true,
                DAY
            )
            .is_err());
        assert!(store
            .record(&path, vec!["app:raw".into()], COMMAND_ID.into(), true, DAY)
            .is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"broken\":");

        store
            .record(&path, vec!["global".into()], COMMAND_ID.into(), true, DAY)
            .unwrap();
        assert_eq!(load(&path, DAY).len(), 1);
    }

    #[test]
    fn shares_result_scopes_and_keeps_existing_context_preferences() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("context-preferences.json");
        let app = "app:0123456789abcdef";
        let choices = "choices:0123456789abcdef";
        let input = "input:0123456789abcdef";
        let results = "results:0123456789abcdef";
        let existing = serde_json::json!([{
            "scope": app,
            "commandId": COMMAND_ID,
            "weight": 2.0,
            "deliberate": 2,
            "updatedAt": DAY,
        }]);
        std::fs::write(&path, existing.to_string()).unwrap();

        let store = CommandPreferenceStore::default();
        store
            .record(
                &path,
                [input, results, "global"].map(str::to_owned).to_vec(),
                COMMAND_ID.into(),
                true,
                DAY,
            )
            .unwrap();
        store
            .record(
                &path,
                [app, choices, results, "global"]
                    .map(str::to_owned)
                    .to_vec(),
                COMMAND_ID.into(),
                true,
                DAY,
            )
            .unwrap();
        let entries = load(&path, DAY);
        let weight = |scope: &str| {
            entries
                .iter()
                .find(|entry| entry.scope == scope)
                .unwrap()
                .weight
        };
        assert_eq!(entries.len(), 5);
        assert_eq!(weight(app), 3.0);
        assert_eq!(weight(input), 1.0);
        assert_eq!(weight(results), 2.0);
    }

    #[test]
    fn does_not_publish_a_preference_when_persistence_fails() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join(FILENAME);
        std::fs::create_dir(&path).unwrap();
        let store = CommandPreferenceStore::default();
        assert!(store
            .record(&path, vec!["global".into()], COMMAND_ID.into(), true, DAY)
            .is_err());
        assert!(store.snapshot(&path, DAY).unwrap().is_empty());
    }
}

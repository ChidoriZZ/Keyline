use std::{fs, io, path::PathBuf, sync::Mutex};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut};

#[cfg(target_os = "macos")]
#[path = "shortcut/macos.rs"]
mod macos;

pub(crate) const TRAY_ID: &str = "launcher";
const FALLBACK: &str = "Ctrl+Shift+Space";

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum Binding {
    DoubleCommand,
    Chord { accelerator: String },
}

impl Binding {
    fn chord(accelerator: &str) -> Self {
        Self::Chord {
            accelerator: accelerator.into(),
        }
    }

    fn parse(self) -> Result<(Self, Option<Shortcut>), String> {
        match self {
            Self::DoubleCommand if cfg!(target_os = "macos") => Ok((self, None)),
            Self::DoubleCommand => Err("双击 Command 仅在 macOS 上可用。".into()),
            Self::Chord { accelerator } => {
                let shortcut = accelerator
                    .parse::<Shortcut>()
                    .map_err(|_| "系统不支持这个快捷键组合。".to_string())?;
                if shortcut.mods.is_empty() && !is_function_key(shortcut.key) {
                    return Err("请使用修饰键加一个普通按键，或单独使用功能键。".into());
                }
                let accelerator = accelerator_for(shortcut);
                Ok((Self::Chord { accelerator }, Some(shortcut)))
            }
        }
    }

    fn label(&self) -> String {
        match self {
            Self::DoubleCommand => "双击 Command".into(),
            Self::Chord { accelerator } => accelerator
                .split('+')
                .map(|key| match key {
                    "Super" if cfg!(target_os = "macos") => "Command",
                    "Super" => "Win",
                    "Alt" if cfg!(target_os = "macos") => "Option",
                    _ => key
                        .strip_prefix("Key")
                        .or_else(|| key.strip_prefix("Digit"))
                        .unwrap_or(key),
                })
                .collect::<Vec<_>>()
                .join(" + "),
        }
    }
}

fn accelerator_for(shortcut: Shortcut) -> String {
    [
        (Modifiers::CONTROL, "Ctrl"),
        (Modifiers::SHIFT, "Shift"),
        (Modifiers::ALT, "Alt"),
        (Modifiers::SUPER, "Super"),
    ]
    .into_iter()
    .filter(|(modifier, _)| shortcut.mods.contains(*modifier))
    .map(|(_, name)| name.to_string())
    .chain(std::iter::once(shortcut.key.to_string()))
    .collect::<Vec<_>>()
    .join("+")
}

impl Default for Binding {
    fn default() -> Self {
        if cfg!(target_os = "macos") {
            Self::DoubleCommand
        } else {
            Self::chord(FALLBACK)
        }
    }
}

fn is_function_key(key: Code) -> bool {
    key.to_string()
        .strip_prefix('F')
        .and_then(|number| number.parse::<u8>().ok())
        .is_some_and(|number| (1..=24).contains(&number))
}

#[derive(Serialize)]
struct Preset {
    label: String,
    binding: Binding,
}

fn presets() -> Vec<Preset> {
    let mut bindings = vec![Binding::default()];
    if cfg!(target_os = "macos") {
        bindings.extend([
            Binding::chord("Shift+Super+Space"),
            Binding::chord("Alt+Space"),
            Binding::chord(FALLBACK),
        ]);
    } else {
        bindings.extend([
            Binding::chord("Ctrl+Alt+Space"),
            Binding::chord("Ctrl+Shift+KeyK"),
            Binding::chord("Ctrl+Shift+KeyP"),
        ]);
    }
    bindings
        .into_iter()
        .map(|binding| Preset {
            label: binding.label(),
            binding,
        })
        .collect()
}

#[derive(Serialize)]
pub(crate) struct ShortcutSettings {
    binding: Binding,
    presets: Vec<Preset>,
    ready: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    fallback: Option<String>,
}

#[derive(Default)]
struct ActiveShortcut {
    binding: Binding,
    chord: Option<Shortcut>,
    double_command_ready: bool,
}

impl ActiveShortcut {
    fn ready(&self) -> bool {
        self.chord.is_some()
            || (self.binding == Binding::DoubleCommand && self.double_command_ready)
    }

    fn fallback(&self) -> Option<String> {
        if self.binding == Binding::DoubleCommand && !self.double_command_ready {
            self.chord.map(accelerator_for)
        } else {
            None
        }
    }

    fn settings(&self) -> ShortcutSettings {
        ShortcutSettings {
            binding: self.binding.clone(),
            presets: presets(),
            ready: self.ready(),
            fallback: self.fallback(),
        }
    }

    fn desired_chord(&self, binding: &Binding, chord: Option<Shortcut>) -> Option<Shortcut> {
        if *binding == Binding::DoubleCommand && !self.double_command_ready {
            Some(self.chord.unwrap_or_else(fallback_chord))
        } else {
            chord
        }
    }
}

#[derive(Default)]
pub(crate) struct LauncherShortcut(Mutex<ActiveShortcut>);

fn fallback_chord() -> Shortcut {
    Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::Space)
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join("launcher-shortcut.json"))
        .map_err(|error| error.to_string())
}

fn load_binding(app: &AppHandle) -> Result<Binding, String> {
    match fs::read(config_path(app)?) {
        Ok(stored) => serde_json::from_slice(&stored).map_err(|error| error.to_string()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Binding::default()),
        Err(error) => Err(error.to_string()),
    }
}

fn store_binding(app: &AppHandle, binding: &Binding) -> Result<(), String> {
    let path = config_path(app)?;
    let directory = path.parent().ok_or("无法定位快捷键设置目录。")?;
    fs::create_dir_all(directory).map_err(|error| error.to_string())?;
    let file = tempfile::NamedTempFile::new_in(directory).map_err(|error| error.to_string())?;
    serde_json::to_writer(file.as_file(), binding).map_err(|error| error.to_string())?;
    file.persist(path).map_err(|error| error.to_string())?;
    Ok(())
}

pub(crate) fn matches(app: &AppHandle, chord: &Shortcut) -> bool {
    app.state::<LauncherShortcut>()
        .0
        .try_lock()
        .is_ok_and(|active| {
            active.chord.as_ref() == Some(chord)
                && (active.binding != Binding::DoubleCommand || !active.double_command_ready)
        })
}

#[tauri::command]
pub(crate) fn shortcut_ready(state: State<'_, LauncherShortcut>) -> bool {
    state.0.lock().unwrap().ready()
}

#[tauri::command]
pub(crate) fn launcher_shortcut_settings(state: State<'_, LauncherShortcut>) -> ShortcutSettings {
    state.0.lock().unwrap().settings()
}

#[tauri::command]
pub(crate) async fn set_launcher_shortcut(
    app: AppHandle,
    binding: Binding,
) -> Result<ShortcutSettings, String> {
    let (binding, chord) = binding.parse()?;
    let (send, mut receive) = tauri::async_runtime::channel(1);
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let _ = send.try_send(commit_binding(&handle, binding, chord));
    })
    .map_err(|error| error.to_string())?;
    receive.recv().await.ok_or("无法更新快捷键设置。")?
}

fn commit_binding(
    app: &AppHandle,
    binding: Binding,
    chord: Option<Shortcut>,
) -> Result<ShortcutSettings, String> {
    let state = app.state::<LauncherShortcut>();
    let mut active = state.0.lock().unwrap();
    let previous = active.chord;
    let desired = active.desired_chord(&binding, chord);
    let new_registration = desired.filter(|shortcut| Some(*shortcut) != previous);
    if let Some(shortcut) = new_registration {
        app.global_shortcut().register(shortcut).map_err(|error| {
            eprintln!("Could not register launcher shortcut: {error}");
            "无法注册这个快捷键，请检查是否被系统或其他应用占用。".to_string()
        })?;
    }
    if let Err(error) = store_binding(app, &binding) {
        remove_chord(app, new_registration);
        eprintln!("Could not save launcher shortcut: {error}");
        return Err("无法保存快捷键设置。".into());
    }

    active.binding = binding;
    active.chord = desired;
    #[cfg(target_os = "macos")]
    macos::set_selected(active.binding == Binding::DoubleCommand);
    let settings = active.settings();
    drop(active);
    if previous != desired {
        remove_chord(app, previous);
    }
    publish(app, &settings);
    Ok(settings)
}

fn remove_chord(app: &AppHandle, chord: Option<Shortcut>) {
    if let Some(chord) = chord {
        if let Err(error) = app.global_shortcut().unregister(chord) {
            eprintln!("Could not unregister launcher shortcut: {error}");
        }
    }
}

fn publish(app: &AppHandle, settings: &ShortcutSettings) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let name = if app.config().identifier == "dev.keyline.launcher.dev" {
            "Keyline Dev"
        } else {
            "Keyline"
        };
        let tooltip = if let Some(accelerator) = settings.fallback.as_deref() {
            format!("{name} · {}", Binding::chord(accelerator).label())
        } else if settings.ready {
            format!("{name} · {}", settings.binding.label())
        } else {
            name.into()
        };
        let _ = tray.set_tooltip(Some(tooltip));
    }
    let _ = app.emit("launcher-shortcut-changed", settings);
}

pub(crate) fn setup(app: &AppHandle) {
    let (binding, chord) = load_binding(app)
        .and_then(Binding::parse)
        .unwrap_or_else(|error| {
            eprintln!("Could not read launcher shortcut: {error}");
            Binding::default()
                .parse()
                .expect("default shortcut is valid")
        });

    let state = app.state::<LauncherShortcut>();
    let mut active = state.0.lock().unwrap();
    active.chord = active.desired_chord(&binding, chord).filter(|shortcut| {
        match app.global_shortcut().register(*shortcut) {
            Ok(()) => true,
            Err(error) => {
                eprintln!("Could not register launcher shortcut: {error}");
                false
            }
        }
    });
    active.binding = binding;
    #[cfg(target_os = "macos")]
    macos::set_selected(active.binding == Binding::DoubleCommand);
    let settings = active.settings();
    drop(active);
    publish(app, &settings);

    #[cfg(target_os = "macos")]
    if let Err(error) = macos::start(app.clone()) {
        eprintln!("Could not start Command double-tap monitor: {error}");
    }
}

#[cfg(target_os = "macos")]
fn double_command_availability(app: &AppHandle, ready: bool) {
    let state = app.state::<LauncherShortcut>();
    let mut active = state.0.lock().unwrap();
    active.double_command_ready = ready;
    if active.binding != Binding::DoubleCommand {
        return;
    }
    if ready {
        remove_chord(app, active.chord.take());
    } else if active.chord.is_none() {
        let chord = fallback_chord();
        match app.global_shortcut().register(chord) {
            Ok(()) => active.chord = Some(chord),
            Err(error) => eprintln!("Could not register fallback launcher shortcut: {error}"),
        }
    }
    let settings = active.settings();
    drop(active);
    publish(app, &settings);
}

#[cfg(target_os = "macos")]
fn double_command_detected(app: &AppHandle) {
    let state = app.state::<LauncherShortcut>();
    let active = state.0.lock().unwrap();
    if active.binding == Binding::DoubleCommand && active.double_command_ready {
        drop(active);
        crate::launcher::request_show(app);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn custom_chords_are_normalized_and_do_not_consume_ordinary_keys_unmodified() {
        let (binding, _) = Binding::chord("cmd+ctrl+k").parse().unwrap();
        assert_eq!(binding, Binding::chord("Ctrl+Super+KeyK"));
        assert!(Binding::chord("KeyK").parse().is_err());
        assert!(Binding::chord("Ctrl").parse().is_err());
        assert!(Binding::chord("F10").parse().is_ok());
        assert!(Binding::chord("Ctrl+F10").parse().is_ok());
    }

    #[test]
    fn presets_match_their_normalized_bindings() {
        for preset in presets() {
            assert_eq!(preset.binding.clone().parse().unwrap().0, preset.binding);
        }
    }

    #[test]
    fn existing_chord_stays_usable_while_waiting_for_command_monitor() {
        let binding = Binding::chord("Ctrl+Alt+KeyK");
        let chord = binding.clone().parse().unwrap().1;
        let mut active = ActiveShortcut {
            binding,
            chord,
            double_command_ready: false,
        };
        assert_eq!(active.desired_chord(&Binding::DoubleCommand, None), chord);
        active.binding = Binding::DoubleCommand;
        assert_eq!(active.fallback().as_deref(), Some("Ctrl+Alt+KeyK"));
        assert!(active.ready());
        active.double_command_ready = true;
        active.chord = None;
        assert!(active.fallback().is_none());
        assert!(active.ready());
    }
}

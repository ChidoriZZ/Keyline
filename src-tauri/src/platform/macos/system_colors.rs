use std::{
    cell::{Cell, RefCell},
    ptr::NonNull,
};

use block2::RcBlock;
use objc2::{rc::Retained, runtime::ProtocolObject, MainThreadMarker};
use objc2_app_kit::{
    NSAppearanceCustomization, NSColor, NSColorSpace, NSSystemColorsDidChangeNotification, NSWindow,
};
use objc2_foundation::{NSNotification, NSNotificationCenter, NSObjectProtocol, NSOperationQueue};
use tauri::{AppHandle, Emitter, WebviewWindow};

use crate::platform::SystemColors;

thread_local! {
    static OBSERVER: RefCell<Option<Retained<ProtocolObject<dyn NSObjectProtocol>>>> =
        const { RefCell::new(None) };
}

pub fn observe_system_colors(app: &AppHandle) {
    stop_observing_system_colors();
    let app = app.clone();
    let notify = RcBlock::new(move |_: NonNull<NSNotification>| {
        let _ = app.emit("system-colors-changed", ());
    });
    // The block captures a thread-safe AppHandle and runs on the main operation queue.
    let observer = unsafe {
        NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
            Some(NSSystemColorsDidChangeNotification),
            None,
            Some(&NSOperationQueue::mainQueue()),
            &notify,
        )
    };
    OBSERVER.with_borrow_mut(move |token| *token = Some(observer));
}

pub fn stop_observing_system_colors() {
    OBSERVER.with_borrow_mut(|token| {
        if let Some(observer) = token.take() {
            // Remove the registration while its token is still retained.
            unsafe { NSNotificationCenter::defaultCenter().removeObserver(observer.as_ref()) };
        }
    });
}

pub fn read_system_colors(window: &WebviewWindow) -> Option<SystemColors> {
    let _main_thread = MainThreadMarker::new()?;
    let pointer = window.ns_window().ok()?;
    // The webview window retains its NSWindow for the duration of this main-thread read.
    let window = unsafe { &*pointer.cast::<NSWindow>() };
    let appearance = window.effectiveAppearance();
    let colors = Cell::new(None);
    let resolve = RcBlock::new(|| colors.set(resolve_system_colors()));
    appearance.performAsCurrentDrawingAppearance(&resolve);
    colors.take()
}

fn resolve_system_colors() -> Option<SystemColors> {
    let space = NSColorSpace::sRGBColorSpace();
    Some(SystemColors {
        accent: css_rgb(&NSColor::controlAccentColor(), &space)?,
        selection: css_rgb(&NSColor::selectedContentBackgroundColor(), &space)?,
        selection_text: css_rgb(&NSColor::alternateSelectedControlTextColor(), &space)?,
    })
}

fn css_rgb(color: &NSColor, space: &NSColorSpace) -> Option<String> {
    let color = color.colorUsingColorSpace(space)?;
    let components = [
        color.redComponent(),
        color.greenComponent(),
        color.blueComponent(),
    ];
    if !components.iter().all(|component| component.is_finite()) {
        return None;
    }
    let [red, green, blue] =
        components.map(|component| (component.clamp(0.0, 1.0) * 255.0).round() as u8);
    Some(format!("#{red:02x}{green:02x}{blue:02x}"))
}

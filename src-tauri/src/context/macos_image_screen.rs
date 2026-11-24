use std::{
    ffi::c_char,
    ptr, slice,
    sync::{mpsc, OnceLock},
    time::{Duration, Instant},
};

use block2::RcBlock;
use objc2::{
    msg_send,
    runtime::{AnyClass, AnyObject, Bool},
    sel,
};
use objc2_app_kit::NSWorkspace;
use objc2_foundation::{NSPoint, NSRect, NSSize};

use super::super::{ax_attribute_name, AxNode, AxReader, CfObject, Point, Ref};
use crate::context::{ContextImage, MAX_IMAGE_BYTES};

const SCREEN_DEADLINE: Duration = Duration::from_millis(380);
const MAX_WINDOW_EDGE: f64 = 4096.0;

extern "C" {
    fn dlopen(path: *const c_char, mode: i32) -> Ref;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFDataCreateMutable(allocator: Ref, capacity: isize) -> Ref;
    fn CFDataGetLength(data: Ref) -> isize;
    fn CFDataGetBytePtr(data: Ref) -> *const u8;
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGImageGetWidth(image: Ref) -> usize;
    fn CGImageGetHeight(image: Ref) -> usize;
    fn CGImageCreateWithImageInRect(image: Ref, rect: NSRect) -> Ref;
}

#[link(name = "ImageIO", kind = "framework")]
extern "C" {
    fn CGImageDestinationCreateWithData(data: Ref, mime: Ref, count: usize, options: Ref) -> Ref;
    fn CGImageDestinationAddImage(destination: Ref, image: Ref, options: Ref);
    fn CGImageDestinationFinalize(destination: Ref) -> bool;
}

fn encode_png(image: Ref) -> Option<ContextImage> {
    unsafe {
        let png_type = ax_attribute_name(c"public.png")?;
        let data = CfObject::from_owned(CFDataCreateMutable(ptr::null_mut(), 0))?;
        let image_destination = CfObject::from_owned(CGImageDestinationCreateWithData(
            data.as_ptr(),
            png_type.as_ptr(),
            1,
            ptr::null_mut(),
        ))?;
        CGImageDestinationAddImage(image_destination.as_ptr(), image, ptr::null_mut());
        if !CGImageDestinationFinalize(image_destination.as_ptr()) {
            return None;
        }
        let len = usize::try_from(CFDataGetLength(data.as_ptr())).ok()?;
        let bytes = CFDataGetBytePtr(data.as_ptr());
        if len == 0 || len > MAX_IMAGE_BYTES || bytes.is_null() {
            return None;
        }
        ContextImage::from_bytes(None, slice::from_raw_parts(bytes, len).to_vec())
    }
}

fn edges(rect: NSRect) -> (f64, f64, f64, f64) {
    (
        rect.origin.x,
        rect.origin.y,
        rect.origin.x + rect.size.width,
        rect.origin.y + rect.size.height,
    )
}

fn bounds(left: f64, top: f64, right: f64, bottom: f64) -> Option<NSRect> {
    ([left, top, right, bottom].into_iter().all(f64::is_finite) && right > left && bottom > top)
        .then(|| {
            NSRect::new(
                NSPoint::new(left, top),
                NSSize::new(right - left, bottom - top),
            )
        })
}

fn intersection(a: NSRect, b: NSRect) -> Option<NSRect> {
    let (al, at, ar, ab) = edges(a);
    let (bl, bt, br, bb) = edges(b);
    bounds(al.max(bl), at.max(bt), ar.min(br), ab.min(bb))
}

fn includes(rect: NSRect, point: Point) -> bool {
    let (left, top, right, bottom) = edges(rect);
    point.x >= left && point.x < right && point.y >= top && point.y < bottom
}

fn same_window_frame(a: NSRect, b: NSRect) -> bool {
    let (al, at, ar, ab) = edges(a);
    let (bl, bt, br, bb) = edges(b);
    [al - bl, at - bt, ar - br, ab - bb]
        .into_iter()
        .all(|n| n.abs() < 2.0)
}

fn crop_image(image: Ref, window: NSRect, target: NSRect) -> Option<ContextImage> {
    if image.is_null() {
        return None;
    }
    let scale_x = unsafe { CGImageGetWidth(image) } as f64 / window.size.width;
    let scale_y = unsafe { CGImageGetHeight(image) } as f64 / window.size.height;
    let target = intersection(window, target)?;
    let (left, top, right, bottom) = edges(target);
    let rect = bounds(
        ((left - window.origin.x) * scale_x).ceil(),
        ((top - window.origin.y) * scale_y).ceil(),
        ((right - window.origin.x) * scale_x).floor(),
        ((bottom - window.origin.y) * scale_y).floor(),
    )?;
    let cropped = CfObject::from_owned(unsafe { CGImageCreateWithImageInRect(image, rect) })?;
    encode_png(cropped.as_ptr())
}

fn load_framework() {
    static LOADED: OnceLock<()> = OnceLock::new();
    LOADED.get_or_init(|| unsafe {
        // The screenshot manager is optional on the earliest supported macOS releases.
        let _ = dlopen(
            c"/System/Library/Frameworks/ScreenCaptureKit.framework/ScreenCaptureKit".as_ptr(),
            1,
        );
    });
}

unsafe fn matching_window(
    content: *mut AnyObject,
    pid: i32,
    frame: NSRect,
) -> Option<(*mut AnyObject, NSRect)> {
    if content.is_null() {
        return None;
    }
    let windows: *mut AnyObject = msg_send![content, windows];
    let count: usize = msg_send![windows, count];
    let mut matched = None;
    for index in 0..count {
        let window: *mut AnyObject = msg_send![windows, objectAtIndex: index];
        let app: *mut AnyObject = msg_send![window, owningApplication];
        if app.is_null() {
            continue;
        }
        let owner: i32 = msg_send![app, processID];
        if owner != pid {
            continue;
        }
        let candidate: NSRect = msg_send![window, frame];
        if !same_window_frame(candidate, frame) {
            continue;
        }
        if matched.is_some() {
            return None;
        }
        matched = Some((window, candidate));
    }
    matched
}

pub(super) fn capture(
    reader: &AxReader,
    image: &CfObject,
    path: &[AxNode],
    window: &CfObject,
    pid: i32,
    point: Point,
) -> Option<ContextImage> {
    if !reader.active() || !unsafe { CGPreflightScreenCaptureAccess() } {
        return None;
    }
    if NSWorkspace::sharedWorkspace()
        .frontmostApplication()?
        .processIdentifier()
        != pid
    {
        return None;
    }
    let window_frame = reader.frame(window)?;
    let mut target = intersection(window_frame, reader.frame(image)?)?;
    for node in path
        .iter()
        .filter(|node| matches!(node.role.as_str(), "AXWebArea" | "AXScrollArea"))
    {
        target = intersection(target, reader.frame(&node.element)?)?;
    }
    if !includes(target, point) {
        return None;
    }

    load_framework();
    let manager = AnyClass::get(c"SCScreenshotManager")?;
    let available: Bool = unsafe {
        msg_send![manager, respondsToSelector: sel!(captureImageWithFilter:configuration:completionHandler:)]
    };
    if !available.as_bool() {
        return None;
    }
    let share = AnyClass::get(c"SCShareableContent")?;
    let filter_class = AnyClass::get(c"SCContentFilter")?;
    let configuration_class = AnyClass::get(c"SCStreamConfiguration")?;
    let (send, receive) = mpsc::sync_channel(1);
    let deadline = reader.deadline.min(Instant::now() + SCREEN_DEADLINE);
    let share_result = RcBlock::new(
        move |content: *mut AnyObject, _error: *mut AnyObject| unsafe {
            let Some((window, frame)) =
                matching_window(content, pid, window_frame).filter(|_| Instant::now() < deadline)
            else {
                let _ = send.try_send(None);
                return;
            };
            let filter: objc2::rc::Retained<AnyObject> = msg_send![
                msg_send![filter_class, alloc], initWithDesktopIndependentWindow: window,
            ];
            let configuration: objc2::rc::Retained<AnyObject> = msg_send![configuration_class, new];
            let native_scale: f32 = msg_send![&*filter, pointPixelScale];
            let scale = f64::from(native_scale)
                .clamp(1.0, 2.0)
                .min(MAX_WINDOW_EDGE / frame.size.width.max(frame.size.height));
            let _: () =
                msg_send![&*configuration, setWidth: (frame.size.width * scale).round() as usize];
            let _: () =
                msg_send![&*configuration, setHeight: (frame.size.height * scale).round() as usize];
            let _: () = msg_send![&*configuration, setShowsCursor: Bool::NO];
            let _: () = msg_send![&*configuration, setIgnoreShadowsSingleWindow: Bool::YES];
            let _: () = msg_send![&*configuration, setIgnoreGlobalClipSingleWindow: Bool::YES];
            let captured = send.clone();
            let completion = RcBlock::new(move |image: Ref, _error: *mut AnyObject| {
                if Instant::now() < deadline {
                    let _ = captured.try_send(crop_image(image, frame, target));
                }
            });
            let _: () = msg_send![
                manager, captureImageWithFilter: &*filter, configuration: &*configuration, completionHandler: &*completion,
            ];
        },
    );
    unsafe {
        let _: () = msg_send![
            share, getShareableContentExcludingDesktopWindows: Bool::YES, onScreenWindowsOnly: Bool::YES,
            completionHandler: &*share_result,
        ];
    }
    receive
        .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .ok()
        .flatten()
}

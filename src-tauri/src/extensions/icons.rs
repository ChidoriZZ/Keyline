use std::{
    fs::{self, File},
    io::{Cursor, Read},
    path::Path,
};

use base64::{engine::general_purpose::STANDARD, Engine};

use super::{friendly, is_link};

const MAX_ICON_BYTES: u64 = 512 * 1024;
const MAX_DIMENSION: u32 = 512;
const PNG_PATH_ERROR: &str = "扩展图标必须是安全的相对 PNG 路径。";
const PNG_FILE_ERROR: &str =
    "扩展图标须是有效的静态 PNG，大小不超过 512 KiB，尺寸不超过 512 × 512。";

pub(crate) fn is_png_path(relative: &str) -> bool {
    relative.len() <= 240
        && relative
            .rsplit_once('.')
            .is_some_and(|(_, extension)| extension.eq_ignore_ascii_case("png"))
        && relative.split('/').all(|component| {
            if component.is_empty()
                || component.starts_with('.')
                || component.ends_with('.')
                || !component
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
            {
                return false;
            }
            let stem = component.split('.').next().unwrap().to_ascii_lowercase();
            !matches!(stem.as_str(), "con" | "prn" | "aux" | "nul")
                && !(stem.len() == 4
                    && (stem.starts_with("com") || stem.starts_with("lpt"))
                    && stem.as_bytes()[3].is_ascii_digit())
        })
}

pub(crate) fn read_png(root: &Path, relative: &str) -> Result<Vec<u8>, String> {
    if !is_png_path(relative) {
        return Err(PNG_PATH_ERROR.into());
    }
    let mut path = root.to_owned();
    let metadata = fs::symlink_metadata(&path).map_err(friendly)?;
    if !metadata.is_dir() || is_link(&metadata) {
        return Err(PNG_PATH_ERROR.into());
    }
    let mut components = relative.split('/').peekable();
    while let Some(component) = components.next() {
        path.push(component);
        let metadata = fs::symlink_metadata(&path).map_err(friendly)?;
        if is_link(&metadata) {
            return Err(PNG_PATH_ERROR.into());
        }
        if components.peek().is_some() {
            if !metadata.is_dir() {
                return Err(PNG_PATH_ERROR.into());
            }
        } else if !metadata.is_file() || metadata.len() > MAX_ICON_BYTES {
            return Err(PNG_FILE_ERROR.into());
        }
    }
    let mut bytes = Vec::new();
    File::open(path)
        .and_then(|file| file.take(MAX_ICON_BYTES + 1).read_to_end(&mut bytes))
        .map_err(friendly)?;
    if bytes.len() as u64 > MAX_ICON_BYTES {
        return Err(PNG_FILE_ERROR.into());
    }
    canonical_png(&bytes).map_err(str::to_owned)
}

fn canonical_png(bytes: &[u8]) -> Result<Vec<u8>, &'static str> {
    let mut decoder = png::Decoder::new_with_limits(
        Cursor::new(bytes),
        png::Limits {
            bytes: 2 * 1024 * 1024,
        },
    );
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let header = decoder.read_header_info().map_err(|_| PNG_FILE_ERROR)?;
    if !(1..=MAX_DIMENSION).contains(&header.width) || !(1..=MAX_DIMENSION).contains(&header.height)
    {
        return Err(PNG_FILE_ERROR);
    }
    let mut reader = decoder.read_info().map_err(|_| PNG_FILE_ERROR)?;
    if reader.info().animation_control().is_some() {
        return Err(PNG_FILE_ERROR);
    }
    let size = reader.output_buffer_size().ok_or(PNG_FILE_ERROR)?;
    let mut pixels = vec![0; size];
    let frame = reader.next_frame(&mut pixels).map_err(|_| PNG_FILE_ERROR)?;
    reader.finish().map_err(|_| PNG_FILE_ERROR)?;

    // Return only the decoded pixels in a PNG written by the host encoder.
    let mut canonical = Vec::new();
    let mut encoder = png::Encoder::new(&mut canonical, frame.width, frame.height);
    encoder.set_color(frame.color_type);
    encoder.set_depth(frame.bit_depth);
    encoder.set_compression(png::Compression::Fast);
    let mut writer = encoder.write_header().map_err(|_| PNG_FILE_ERROR)?;
    writer
        .write_image_data(&pixels[..frame.buffer_size()])
        .map_err(|_| PNG_FILE_ERROR)?;
    writer.finish().map_err(|_| PNG_FILE_ERROR)?;
    if canonical.len() as u64 > MAX_ICON_BYTES {
        return Err(PNG_FILE_ERROR);
    }
    Ok(canonical)
}

pub(crate) fn data_url(png: &[u8]) -> String {
    let mut url = String::from("data:image/png;base64,");
    STANDARD.encode_string(png, &mut url);
    url
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(width: u32, height: u32) -> Vec<u8> {
        let mut bytes = Vec::new();
        let mut writer = png::Encoder::new(&mut bytes, width, height)
            .write_header()
            .unwrap();
        writer
            .write_image_data(&vec![0; width as usize * height as usize])
            .unwrap();
        writer.finish().unwrap();
        bytes
    }

    #[test]
    fn copies_only_a_valid_bounded_png() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("icon.png");
        std::fs::write(&path, png(16, 16)).unwrap();
        let validated = read_png(directory.path(), "icon.png").unwrap();
        assert!(data_url(&validated).starts_with("data:image/png;base64,iVBORw0K"));

        let mut corrupt = png(16, 16);
        corrupt.truncate(corrupt.len() - 12);
        for invalid in [corrupt, png(513, 1), vec![0; MAX_ICON_BYTES as usize + 1]] {
            std::fs::write(&path, invalid).unwrap();
            assert!(read_png(directory.path(), "icon.png").is_err());
        }
    }

    #[test]
    fn rejects_absolute_external_and_traversing_paths() {
        for invalid in [
            "../icon.png",
            "/icon.png",
            "assets/../icon.png",
            "assets//icon.png",
            "C:/icon.png",
            "assets\\icon.png",
            "https://example.test/icon.png",
            "CON.png",
            "icon.svg",
        ] {
            assert!(!is_png_path(invalid), "accepted {invalid}");
        }
        assert!(is_png_path("assets/brand/Icon.PNG"));
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinked_asset_components() {
        use std::os::unix::fs::symlink;

        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let icon = outside.path().join("icon.png");
        fs::write(&icon, png(4, 4)).unwrap();
        symlink(&icon, root.path().join("link.png")).unwrap();
        symlink(outside.path(), root.path().join("assets")).unwrap();
        assert!(read_png(root.path(), "link.png").is_err());
        assert!(read_png(root.path(), "assets/icon.png").is_err());
    }
}

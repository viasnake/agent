use crate::theme;
use eframe::egui::{FontId, TextFormat, text::LayoutJob};
use serde::de::IgnoredAny;

pub(super) fn format(source: &str) -> Option<LayoutJob> {
    const MAX_BYTES: usize = 256 * 1024;
    if source.len() > MAX_BYTES {
        return None;
    }
    // Validate the whole document without collecting keys or converting numbers.
    serde_json::from_str::<IgnoredAny>(source).ok()?;
    let style = |color| TextFormat {
        line_height: Some(21.),
        ..TextFormat::simple(FontId::monospace(14.), color)
    };
    let mut job = LayoutJob::default();
    let mut depth = 0usize;
    let mut rest = source.trim_ascii_start();
    // Bound layout work even for dense arrays of empty containers.
    for _ in 0..8192 {
        let first = *rest.as_bytes().first()?;
        let len = match first {
            b'[' | b'{' | b']' | b'}' | b':' | b',' => 1,
            _ => {
                // Let serde find the end of each scalar, including escaped strings.
                let mut values = serde_json::Deserializer::from_str(rest).into_iter::<IgnoredAny>();
                values.next()?.ok()?;
                values.byte_offset()
            }
        };
        let (token, tail) = rest.split_at(len);
        rest = tail.trim_ascii_start();
        let closing = matches!(token, "]" | "}");
        if closing {
            depth = depth.checked_sub(1)?;
        }
        // Keep empty objects and arrays on one line.
        let after_open = job.text.ends_with(['[', '{']);
        if job.text.ends_with(',') || after_open != closing {
            job.append(
                &format!("\n{}", "  ".repeat(depth)),
                0.,
                style(theme::MUTED),
            );
        }
        let (text, color) = match first {
            b'[' | b'{' => {
                depth += 1;
                if depth > 32 {
                    return None;
                }
                (token, theme::MUTED)
            }
            b':' => (": ", theme::MUTED),
            b',' | b']' | b'}' => (token, theme::MUTED),
            b'"' if rest.starts_with(':') => (token, theme::BLUE),
            b'"' => (token, theme::TEXT),
            _ => (token, theme::GREEN),
        };
        job.append(text, 0., style(color));
        if job.text.len() > MAX_BYTES {
            return None;
        }
        if rest.is_empty() {
            return Some(job);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retains_key_order_duplicates_and_literal_spelling() {
        let job = format(r#" {"z": 1.2300e+999,"あ" : [true, null, {}, [ ]],"z":"\",}\\\u3042"} "#)
            .unwrap();
        assert_eq!(
            job.text,
            r#"{
  "z": 1.2300e+999,
  "あ": [
    true,
    null,
    {},
    []
  ],
  "z": "\",}\\\u3042"
}"#
        );
        assert!(job.sections.iter().any(|s| s.format.color == theme::BLUE));
        assert_eq!(format("  -0  ").unwrap().text, "-0");
    }

    #[test]
    fn invalid_or_excessive_layouts_fall_back_to_source() {
        for source in ["", "[1,]", "true false", r#"{"x":"\q"}"#] {
            assert!(format(source).is_none());
        }
        assert!(format(&format!("{}{}", "[".repeat(33), "]".repeat(33))).is_none());
        assert!(format(&format!("[{}0]", "0,".repeat(4096))).is_none());
        let large = format!(r#"["{}"]"#, "a".repeat(256 * 1024 - 4));
        assert!(format(&large).is_none());
    }
}

//! Lightweight HTML sanitization and compact text extraction for mail bodies.
//!
//! Strips `<script>`, `<style>`, `<head>`, `<noscript>`, `<template>`, `<svg>`,
//! `<iframe>`, HTML comments, hidden tracking pixels (`1x1` / `0x0` / `display:none`),
//! and collapses noisy whitespace before handing content to LLMs.

/// Sanitize raw HTML and convert it into clean, compact plain text suitable for
/// untrusted mail summaries without wasting tokens on CSS, scripts, or tracking
/// markup.
pub fn html_to_clean_text(raw_html: &str) -> String {
    let stripped = strip_noisy_html_blocks(raw_html);
    let text = mail_parser::decoders::html::html_to_text(&stripped);
    collapse_noisy_whitespace(&text)
}

/// Remove `<script>`, `<style>`, `<head>`, `<noscript>`, `<template>`, `<svg>`,
/// `<iframe>`, HTML comments, and 1x1 / hidden tracking `<img>` tags.
pub fn strip_noisy_html_blocks(html: &str) -> String {
    let without_comments = strip_html_comments(html);
    let mut current = without_comments;
    for tag in [
        "script", "style", "head", "noscript", "template", "svg", "iframe",
    ] {
        current = strip_paired_tag(&current, tag);
    }
    strip_tracking_images(&current)
}

fn strip_html_comments(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("<!--") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 4..];
        if let Some(end) = after.find("-->") {
            rest = &after[end + 3..];
        } else {
            return out;
        }
    }
    out.push_str(rest);
    out
}

fn strip_paired_tag(input: &str, tag: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let open_prefix = format!("<{tag}");
    let close_tag = format!("</{tag}");
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0usize;

    while let Some(rel_start) = lower[cursor..].find(&open_prefix) {
        let start = cursor + rel_start;
        let after_name = start + open_prefix.len();
        let next_byte = lower.as_bytes().get(after_name).copied();
        let is_tag_boundary = matches!(
            next_byte,
            None | Some(b'>' | b'/' | b' ' | b'\t' | b'\r' | b'\n')
        );
        if !is_tag_boundary {
            out.push_str(&input[cursor..after_name]);
            cursor = after_name;
            continue;
        }

        out.push_str(&input[cursor..start]);

        // Find end of opening tag.
        let Some(rel_open_end) = lower[after_name..].find('>') else {
            return out;
        };
        let open_end = after_name + rel_open_end;
        // Self-closing tag such as `<svg ... />`.
        if input[..open_end].trim_end().ends_with('/') {
            cursor = open_end + 1;
            continue;
        }

        // Find matching closing tag.
        let body_start = open_end + 1;
        if let Some(rel_close) = lower[body_start..].find(&close_tag) {
            let close_start = body_start + rel_close;
            if let Some(rel_close_end) = lower[close_start..].find('>') {
                cursor = close_start + rel_close_end + 1;
                continue;
            }
        }
        // Unclosed noisy tag: drop remaining tail.
        return out;
    }

    out.push_str(&input[cursor..]);
    out
}

fn strip_tracking_images(input: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0usize;

    while let Some(rel_start) = lower[cursor..].find("<img") {
        let start = cursor + rel_start;
        let after_name = start + 4;
        let next_byte = lower.as_bytes().get(after_name).copied();
        let is_tag_boundary = matches!(
            next_byte,
            None | Some(b'>' | b'/' | b' ' | b'\t' | b'\r' | b'\n')
        );
        if !is_tag_boundary {
            out.push_str(&input[cursor..after_name]);
            cursor = after_name;
            continue;
        }
        let Some(rel_end) = lower[after_name..].find('>') else {
            break;
        };
        let end = after_name + rel_end;
        let tag_lower = &lower[start..=end];
        let is_tracker = tag_lower.contains("width=\"1\"")
            || tag_lower.contains("width='1'")
            || tag_lower.contains("width=\"0\"")
            || tag_lower.contains("height=\"1\"")
            || tag_lower.contains("height='1'")
            || tag_lower.contains("height=\"0\"")
            || tag_lower.contains("display:none")
            || tag_lower.contains("display: none")
            || tag_lower.contains("visibility:hidden")
            || tag_lower.contains("visibility: hidden");

        out.push_str(&input[cursor..start]);
        if !is_tracker {
            out.push_str(&input[start..=end]);
        }
        cursor = end + 1;
    }

    out.push_str(&input[cursor..]);
    out
}

fn collapse_noisy_whitespace(text: &str) -> String {
    let mut lines: Vec<String> = Vec::new();
    let mut empty_run = 0usize;

    for raw_line in text.lines() {
        let cleaned = raw_line
            .replace('\u{00a0}', " ")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        if cleaned.is_empty() {
            empty_run += 1;
            if empty_run <= 1 && !lines.is_empty() {
                lines.push(String::new());
            }
        } else {
            empty_run = 0;
            lines.push(cleaned);
        }
    }

    while lines.last().is_some_and(String::is_empty) {
        lines.pop();
    }

    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use mail_parser::MessageParser;

    #[test]
    fn strips_style_script_comments_and_tracking_pixels() {
        let html = r#"
        <html>
          <head>
            <title>Ignored Head</title>
            <style>body { color: red; .noise { display: block; } }</style>
          </head>
          <body>
            <!-- tracking comment -->
            <script type="text/javascript">alert('xss');</script>
            <table><tr><td><p>尊敬的客户，您好！</p></td></tr></table>
            <img src="https://track.example.com/pixel.gif" width="1" height="1" alt="pixel" />
            <p>会议时间：明天上午 10:00。</p>
            <svg><path d="M0 0 L10 10"/></svg>
          </body>
        </html>
        "#;

        let text = html_to_clean_text(html);
        assert!(text.contains("尊敬的客户，您好！"));
        assert!(text.contains("会议时间：明天上午 10:00。"));
        assert!(!text.contains("color: red"));
        assert!(!text.contains("alert('xss')"));
        assert!(!text.contains("tracking comment"));
        assert!(!text.contains("Ignored Head"));
        assert!(!text.contains("pixel"));
    }

    #[test]
    fn decodes_gbk_and_gb18030_chinese_mime_headers_and_body() {
        // "项目进度通知" in GBK: CF EE C4 BF BD F8 B6 C8 CD A8 D6 AA
        // Base64 of those GBK bytes: z+7Ev734tsjNqNaq
        // "本周进展顺利" in GB18030: B1 BE D6 DC BD F8 D5 B9 CB B3 C0 FB
        let mut raw = Vec::new();
        raw.extend_from_slice(
            b"From: =?GBK?B?z+7Ev734tsjNqNaq?= <pm@example.com>\r\n\
              Subject: =?GBK?B?z+7Ev734tsjNqNaq?=\r\n\
              MIME-Version: 1.0\r\n\
              Content-Type: text/plain; charset=gb18030\r\n\
              Content-Transfer-Encoding: 8bit\r\n\
              \r\n",
        );
        raw.extend_from_slice(&[
            0xB1, 0xBE, 0xD6, 0xDC, 0xBD, 0xF8, 0xD5, 0xB9, 0xCB, 0xB3, 0xC0, 0xFB,
        ]);

        let message = MessageParser::default().parse(&raw).expect("parse gbk mail");
        assert_eq!(message.subject(), Some("项目进度通知"));
        assert_eq!(
            message.from().and_then(|a| a.first()).and_then(|a| a.name()),
            Some("项目进度通知")
        );
        assert_eq!(message.body_text(0).as_deref(), Some("本周进展顺利"));
    }
}

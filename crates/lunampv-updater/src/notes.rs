use serde::{Deserialize, Serialize};

/// One structured section of cleaned in-app release notes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReleaseNoteSection {
    pub heading: String,
    pub items: Vec<String>,
}

/// Structured, web-noise-stripped release notes suitable for native UI rendering.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FormattedReleaseNotes {
    pub summary: Option<String>,
    pub sections: Vec<ReleaseNoteSection>,
    pub has_changelog: bool,
}

const SKIPPED_HEADINGS: &[&str] = &[
    "downloads",
    "download",
    "quick start",
    "quickstart",
    "sha-256 checksums",
    "sha256 checksums",
    "checksums",
    "assets",
    "verification",
];

/// Parses a GitHub Release markdown body, stripping web-only Downloads / Quick Start /
/// SHA-256 Checksums sections, Markdown pipe tables, and CI build footer blockquotes.
pub fn parse_release_notes(raw_body: &str) -> FormattedReleaseNotes {
    let mut summary_lines: Vec<String> = Vec::new();
    let mut sections: Vec<ReleaseNoteSection> = Vec::new();
    let mut current_heading: Option<String> = None;
    let mut current_items: Vec<String> = Vec::new();
    let mut skipping_section = false;
    let mut in_code_block = false;

    for raw_line in raw_body.lines() {
        let line = raw_line.trim();

        if line.starts_with("```") {
            in_code_block = !in_code_block;
            continue;
        }
        if in_code_block {
            continue;
        }

        if line.is_empty() || line == "---" || line == "***" {
            continue;
        }

        // Strip Markdown pipe tables (`| col | col |` and separator rows `|---|---|`).
        if line.starts_with('|') && line.ends_with('|') {
            continue;
        }

        // Strip CI build footer blockquotes.
        if line.starts_with('>') {
            continue;
        }

        // Detect Markdown headings (`#`, `##`, `###`, `####`).
        if let Some(heading_text) = strip_markdown_heading(line) {
            flush_section(&mut sections, &mut current_heading, &mut current_items);
            let normalized = heading_text.to_ascii_lowercase();
            if SKIPPED_HEADINGS.iter().any(|h| normalized.contains(h)) {
                skipping_section = true;
            } else {
                skipping_section = false;
                current_heading = Some(heading_text.to_string());
            }
            continue;
        }

        if skipping_section {
            continue;
        }

        if let Some(bullet) = strip_bullet_prefix(line) {
            if current_heading.is_none() {
                current_heading = Some("Highlights".to_string());
            }
            if !bullet.is_empty() {
                current_items.push(bullet.to_string());
            }
        } else if current_heading.is_some() {
            current_items.push(line.to_string());
        } else {
            summary_lines.push(line.to_string());
        }
    }

    flush_section(&mut sections, &mut current_heading, &mut current_items);

    let summary = if summary_lines.is_empty() {
        None
    } else {
        Some(summary_lines.join(" "))
    };
    let has_changelog = summary.is_some() || !sections.is_empty();

    FormattedReleaseNotes {
        summary,
        sections,
        has_changelog,
    }
}

fn flush_section(
    sections: &mut Vec<ReleaseNoteSection>,
    heading: &mut Option<String>,
    items: &mut Vec<String>,
) {
    if let Some(h) = heading.take()
        && !items.is_empty()
    {
        sections.push(ReleaseNoteSection {
            heading: h,
            items: std::mem::take(items),
        });
    } else {
        items.clear();
    }
}

fn strip_markdown_heading(line: &str) -> Option<&str> {
    let trimmed = line.trim_start_matches('#');
    if trimmed.len() == line.len() {
        return None;
    }
    let after = trimmed.strip_prefix(' ')?;
    let cleaned = after.trim().trim_end_matches('#').trim();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

fn strip_bullet_prefix(line: &str) -> Option<&str> {
    line.strip_prefix("- ")
        .or_else(|| line.strip_prefix("* "))
        .or_else(|| line.strip_prefix("+ "))
        .map(str::trim)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_web_tables_and_preserves_structured_changelog() {
        let raw = r#"
LunaMPV v0.2.0 improves playback telemetry and self-update safety.

### Features
- **Quality Lab**: Added ArtCNN shader chain presets
- **Watch Together**: Added zero-copy HTTP Range sharing

### Fixes
- Fixed macOS tray icon theme switching

### Downloads
| Platform | File |
| --- | --- |
| macOS | LunaMPV-v0.2.0-macos-arm64.dmg |

### SHA-256 Checksums
```text
aaaa  LunaMPV-v0.2.0-macos-arm64.zip
```

> Built automatically by GitHub Actions
"#;

        let notes = parse_release_notes(raw);
        assert!(notes.has_changelog);
        assert!(notes.summary.unwrap_or_default().contains("v0.2.0"));
        assert_eq!(notes.sections.len(), 2);
        assert_eq!(notes.sections[0].heading, "Features");
        assert_eq!(notes.sections[0].items.len(), 2);
        assert_eq!(notes.sections[1].heading, "Fixes");
        assert_eq!(notes.sections[1].items.len(), 1);
    }

    #[test]
    fn handles_legacy_downloads_only_body_cleanly() {
        let raw = r#"
### Downloads
| File | Size |
| --- | --- |
| LunaMPV-v0.1.0.zip | 20 MB |

> Automated CI release
"#;
        let notes = parse_release_notes(raw);
        assert!(!notes.has_changelog);
        assert!(notes.sections.is_empty());
        assert!(notes.summary.is_none());
    }
}

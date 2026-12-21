/// Convert the complete report before applying the OS banner's display budget.
pub(super) fn plain_text(markdown: &str) -> String {
    let text = markdown.trim_start();
    let text = text.strip_prefix('【').and_then(|rest| rest.split_once('】')).map_or(text, |(_, rest)| rest);
    let mut lines = Vec::new();
    let mut fence = None;
    let mut html = None;
    for raw in text.lines() {
        let line = raw.trim();
        let marker = line.chars().next().filter(|c| matches!(c, '`' | '~'))
            .map(|ch| (ch, line.chars().take_while(|c| *c == ch).count()));
        if let Some((ch, len)) = fence {
            if marker.is_some_and(|(c, n)| c == ch && n >= len && line[n..].trim().is_empty()) {
                fence = None;
            } else if !line.is_empty() {
                lines.push((true, collapse(line)));
            }
            continue;
        }
        if html.is_none() && marker.is_some_and(|(_, n)| n >= 3) {
            fence = marker;
            continue;
        }
        if html.is_none() && !line.is_empty() && line.chars().all(|c| matches!(c, '-' | '*' | '_' | '=' | ' ')) {
            continue;
        }
        let mut line = line;
        if html.is_none() {
            while let Some(rest) = line.strip_prefix('>') { line = rest.trim_start(); }
            if let Some((marks, rest)) = line.split_once(' ') {
                if marks.len() <= 6 && marks.bytes().all(|b| b == b'#') {
                    line = rest.trim().trim_end_matches('#').trim_end();
                }
            }
        }
        let list = html.is_none().then(|| list_item(line)).flatten();
        let pre = html == Some(HtmlBlock::Pre) || line.to_ascii_lowercase().contains("<pre");
        let plain = collapse(&inline(list.unwrap_or(line), &mut html, 0));
        if !plain.is_empty() { lines.push((pre, if list.is_some() { format!("• {plain}") } else { plain })); }
    }
    let mut result = String::new();
    let mut previous_code = false;
    for (code, line) in lines {
        if !result.is_empty() { result.push(if code && previous_code { ' ' } else { '\n' }); }
        result.push_str(&line);
        previous_code = code;
    }
    result
}

fn collapse(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn list_item(line: &str) -> Option<&str> {
    let (marker, text) = line.split_once(' ')?;
    let ordered = marker.strip_suffix(['.', ')']).is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()));
    (ordered || matches!(marker, "-" | "+" | "*" | "•")).then_some(text)
}

#[derive(Clone, Copy, PartialEq)]
enum HtmlBlock { Pre, Script, Style, Comment }

fn tag(text: &str) -> Option<(&str, &str)> {
    let text = text.strip_prefix('<')?;
    let name = text.trim_start_matches('/').split(|c: char| c.is_whitespace() || matches!(c, '/' | '>')).next()?;
    if !name.starts_with(|c: char| c.is_ascii_alphabetic()) || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return None;
    }
    let mut quote = None;
    for (index, ch) in text.char_indices() {
        match quote {
            Some(active) if active == ch => quote = None,
            None if matches!(ch, '\'' | '"') => quote = Some(ch),
            None if ch == '>' => return Some((&text[..index], &text[index + 1..])),
            _ => {}
        }
    }
    None
}

fn entity(text: &str) -> Option<(char, &str)> {
    let (name, rest) = text.strip_prefix('&')?.split_once(';')?;
    let ch = match name {
        "amp" => '&', "lt" => '<', "gt" => '>', "quot" => '"', "apos" | "#39" => '\'', "nbsp" => ' ',
        _ => {
            let code = name.strip_prefix('#')?;
            let value = if let Some(hex) = code.strip_prefix(['x', 'X']) { u32::from_str_radix(hex, 16).ok()? }
                else { code.parse::<u32>().ok()? };
            char::from_u32(value)?
        }
    };
    Some((ch, rest))
}

fn link(text: &str) -> Option<(&str, &str)> {
    let text = text.strip_prefix('!').unwrap_or(text).strip_prefix('[')?;
    let mut brackets = 1;
    let mut escaped = false;
    for (index, ch) in text.char_indices() {
        if std::mem::take(&mut escaped) { continue; }
        match ch { '[' => brackets += 1, ']' => brackets -= 1, '\\' => escaped = true, _ => {} }
        if brackets != 0 { continue; }
        let rest = &text[index + 1..];
        if let Some(url) = rest.strip_prefix('(') {
            let mut depth = 1;
            for (end, ch) in url.char_indices() {
                if std::mem::take(&mut escaped) { continue; }
                match ch { '(' => depth += 1, ')' => depth -= 1, '\\' => escaped = true, _ => {} }
                if depth == 0 { return Some((&text[..index], &url[end + 1..])); }
            }
        } else if let Some(reference) = rest.strip_prefix('[') {
            return reference.split_once(']').map(|(_, rest)| (&text[..index], rest));
        }
        return None;
    }
    None
}

fn inline(mut text: &str, html: &mut Option<HtmlBlock>, depth: usize) -> String {
    let mut out = String::new();
    while !text.is_empty() {
        if let Some(block @ (HtmlBlock::Script | HtmlBlock::Style | HtmlBlock::Comment)) = *html {
            let lower = text.to_ascii_lowercase();
            let mut ends = match block { HtmlBlock::Script => lower.match_indices("</script"), HtmlBlock::Style => lower.match_indices("</style"), _ => lower.match_indices("-->") };
            let Some(rest) = ends.find_map(|(index, end)| {
                if block == HtmlBlock::Comment { Some(&text[index + end.len()..]) }
                else { tag(&text[index..]).and_then(|(tag, rest)| tag.trim_end().eq_ignore_ascii_case(&end[1..]).then_some(rest)) }
            }) else { break };
            *html = None;
            text = rest;
            continue;
        }
        if let Some(rest) = text.strip_prefix("<!--") {
            *html = Some(HtmlBlock::Comment);
            text = rest;
            continue;
        }
        if let Some((tag, rest)) = tag(text) {
            let name = tag.split_whitespace().next().unwrap_or(tag).trim_end_matches('/').to_ascii_lowercase();
            match name.as_str() {
                "/pre" => *html = None,
                _ if *html == Some(HtmlBlock::Pre) => {}
                "pre" => *html = Some(HtmlBlock::Pre),
                "script" => *html = Some(HtmlBlock::Script),
                "style" => *html = Some(HtmlBlock::Style),
                "br" | "/p" | "/div" | "/li" => out.push(' '),
                _ => {}
            }
            text = rest;
            continue;
        }
        if text.starts_with('&') {
            // Entities are short; look only as far as a possible terminator.
            if let Some(end) = text.as_bytes().iter().take(16).position(|b| *b == b';') {
                if let Some((ch, _)) = entity(&text[..=end]) { out.push(ch); text = &text[end + 1..]; continue; }
            }
        }
        if html.is_none() {
            if let Some(ch) = text.strip_prefix('\\').and_then(|s| s.chars().next()).filter(char::is_ascii_punctuation) {
                out.push(ch);
                text = &text[2..];
                continue;
            }
            if text.starts_with('`') {
                let len = text.bytes().take_while(|b| *b == b'`').count();
                let marker = &text[..len];
                if let Some((code, rest)) = text[len..].split_once(marker) { out.push_str(code); text = rest; continue; }
            }
            if depth < 16 && (text.starts_with('[') || text.starts_with("![")) {
                if let Some((anchor, rest)) = link(text) {
                    out.push_str(&inline(anchor, &mut None, depth + 1));
                    text = rest;
                    continue;
                }
            }
            if depth < 16 {
                let emphasis = ["***", "___", "**", "__", "~~", "*", "_"].into_iter().find_map(|marker| {
                    let (inside, rest) = text.strip_prefix(marker)?.split_once(marker)?;
                    (!inside.is_empty() && inside.trim() == inside).then_some((inside, rest))
                });
                if let Some((inside, rest)) = emphasis {
                    out.push_str(&inline(inside, &mut None, depth + 1));
                    text = rest;
                    continue;
                }
            }
        }
        let ch = text.chars().next().unwrap();
        out.push(ch);
        text = &text[ch.len_utf8()..];
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clips_after_a_complete_visible_character() {
        for cluster in ["e\u{301}", "👩🏽‍💻", "🇨🇳", "1️⃣", "한", "क्ष"] {
            assert_eq!(clip(&format!("{cluster}{cluster}x"), 1), cluster);
        }
        assert_eq!(clip("首个字符", 2), "首个");
        assert_eq!(clip("abc", 0), "");
    }

    #[test]
    fn preserves_code_and_removes_formatting_and_invisible_html() {
        let source = "【内部】\n# **Result**\n> ~~old~~\n1. [one](https://example.test/a(b)) and ![alt](img)\n- `x_y`\n```rust\nlet   x = 1;\n// <b>\n```\n<pre>\n  a  &lt; b\n  c\n</pre>\n<script type=\"test\">two\n<b>hidden</b></SCRIPT>\n<style>hidden</style><b>Visible</b>";
        assert_eq!(plain_text(source), "Result\nold\n• one and alt\n• x_y\nlet x = 1; // <b> a < b c\nVisible");
    }
}
/// Safely clip the display text without a new runtime dependency. Treat
/// combining characters, emoji sequences and script joiners as continuations.
pub(super) fn clip(text: &str, limit: usize) -> &str {
    let mut count = 0;
    let mut previous = '\0';
    let mut regional = 0;
    let mut conjunct = false;
    for (index, ch) in text.char_indices() {
        let flag = matches!(ch, '\u{1f1e6}'..='\u{1f1ff}');
        let extend = is_extension(ch);
        let joined = index > 0 && ((previous == '\r' && ch == '\n') || (!previous.is_control() && !ch.is_control() && (
            extend || previous == '\u{200d}' || is_prepend(previous) || (flag && regional % 2 == 1)
                || hangul_join(previous, ch) || (conjunct && ch.is_alphabetic())
        )));
        if !joined {
            if count == limit { return &text[..index]; }
            count += 1;
        }
        regional = if flag { regional + 1 } else { 0 };
        conjunct = is_virama(ch) || (extend && conjunct);
        previous = ch;
    }
    text
}

fn is_extension(ch: char) -> bool {
    matches!(ch,
        '\u{0300}'..='\u{036f}' | '\u{0483}'..='\u{0489}' | '\u{0591}'..='\u{05bd}' | '\u{05bf}' | '\u{05c1}'..='\u{05c2}' | '\u{05c4}'..='\u{05c5}' | '\u{05c7}' |
        '\u{0610}'..='\u{061a}' | '\u{064b}'..='\u{065f}' | '\u{0670}' | '\u{06d6}'..='\u{06ed}' |
        '\u{0900}'..='\u{0903}' | '\u{093a}'..='\u{093c}' | '\u{093e}'..='\u{094f}' | '\u{0951}'..='\u{0957}' | '\u{0962}'..='\u{0963}' |
        '\u{0981}'..='\u{0983}' | '\u{09bc}' | '\u{09be}'..='\u{09cd}' | '\u{09d7}' | '\u{09e2}'..='\u{09e3}' |
        '\u{0e31}' | '\u{0e33}'..='\u{0e3a}' | '\u{0e47}'..='\u{0e4e}' | '\u{0eb1}' | '\u{0eb3}'..='\u{0ebc}' | '\u{0ec8}'..='\u{0ece}' |
        '\u{1ab0}'..='\u{1aff}' | '\u{1dc0}'..='\u{1dff}' | '\u{200c}'..='\u{200d}' | '\u{20d0}'..='\u{20ff}' | '\u{3099}'..='\u{309a}' |
        '\u{fe00}'..='\u{fe0f}' | '\u{fe20}'..='\u{fe2f}' | '\u{ff9e}'..='\u{ff9f}' | '\u{1f3fb}'..='\u{1f3ff}' | '\u{e0020}'..='\u{e007f}' | '\u{e0100}'..='\u{e01ef}'
    ) || is_virama(ch)
}

fn is_virama(ch: char) -> bool {
    matches!(ch, '\u{094d}' | '\u{09cd}' | '\u{0acd}' | '\u{0b4d}' | '\u{0c4d}' | '\u{0d4d}' | '\u{1039}' | '\u{17d2}' |
        '\u{1a60}' | '\u{1b44}' | '\u{1bab}' | '\u{a9c0}' | '\u{aaf6}' | '\u{10a3f}' | '\u{11133}' | '\u{113d0}' | '\u{1193e}' | '\u{11a47}' | '\u{11a99}' | '\u{11f42}')
}

fn is_prepend(ch: char) -> bool {
    matches!(ch, '\u{0600}'..='\u{0605}' | '\u{06dd}' | '\u{070f}' | '\u{0890}'..='\u{0891}' | '\u{08e2}' | '\u{0d4e}' |
        '\u{110bd}' | '\u{110cd}' | '\u{111c2}'..='\u{111c3}' | '\u{113d1}' | '\u{1193f}' | '\u{11941}' | '\u{11a84}'..='\u{11a89}' | '\u{11d46}' | '\u{11f02}')
}

fn hangul_join(a: char, b: char) -> bool {
    let l = |ch| matches!(ch, '\u{1100}'..='\u{115f}' | '\u{a960}'..='\u{a97c}');
    let v = |ch| matches!(ch, '\u{1160}'..='\u{11a7}' | '\u{d7b0}'..='\u{d7c6}');
    let t = |ch| matches!(ch, '\u{11a8}'..='\u{11ff}' | '\u{d7cb}'..='\u{d7fb}');
    let syllable = |ch| matches!(ch, '\u{ac00}'..='\u{d7a3}');
    let lv = syllable(a) && (a as u32 - 0xac00) % 28 == 0;
    (l(a) && (l(b) || v(b) || syllable(b))) || ((v(a) || lv) && (v(b) || t(b))) || ((t(a) || syllable(a)) && t(b))
}

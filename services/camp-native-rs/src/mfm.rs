// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

use std::collections::HashSet;
fn entity(s: &str) -> Option<(char, usize)> {
    let n = s
        .bytes()
        .take_while(|b| b.is_ascii_alphanumeric() || *b == b'#')
        .count();
    if s.as_bytes().get(n) != Some(&b';') {
        return None;
    }
    let name = &s[..n];
    let value = match name {
        "amp" => '&',
        "lt" => '<',
        "gt" => '>',
        "quot" => '"',
        "apos" => '\'',
        "nbsp" => ' ',
        "copy" => '©',
        "reg" => '®',
        "hellip" => '…',
        "mdash" => '—',
        "ndash" => '–',
        _ => {
            let numeric = name.strip_prefix('#')?;
            let (digits, base) = match numeric.strip_prefix(['x', 'X']) {
                Some(hex) => (hex, 16),
                None => (numeric, 10),
            };
            char::from_u32(u32::from_str_radix(digits, base).ok()?)?
        }
    };
    Some((value, n + 1))
}
fn tag_end(tag: &str) -> Option<usize> {
    let mut quote = 0;
    for (i, b) in tag.bytes().enumerate() {
        if quote != 0 {
            if b == quote {
                quote = 0;
            }
        } else if matches!(b, b'\'' | b'"') {
            quote = b;
        } else if b == b'>' {
            return Some(i + 1);
        }
    }
    None
}
pub fn html_to_plain_text(html: &str) -> String {
    let mut s = html;
    let mut out = String::new();
    let mut space = false;
    let mut hidden: Option<&str> = None;
    while !s.is_empty() {
        if let Some(name) = hidden {
            let Some(pos) = s.find("</") else {
                break;
            };
            s = &s[pos + 2..];
            if s.get(..name.len())
                .is_some_and(|t| t.eq_ignore_ascii_case(name))
                && s.as_bytes()
                    .get(name.len())
                    .is_some_and(|b| b.is_ascii_whitespace() || *b == b'>' || *b == b'/')
            {
                let Some(end) = tag_end(s) else {
                    break;
                };
                s = &s[end..];
                hidden = None;
            }
            continue;
        }
        if let Some(comment) = s.strip_prefix("<!--") {
            let Some(end) = comment.find("-->") else {
                break;
            };
            s = &comment[end + 3..];
            space = true;
            continue;
        }
        if let Some(tag) = s.strip_prefix('<') {
            let name_start = tag.strip_prefix('/').unwrap_or(tag);
            if name_start
                .as_bytes()
                .first()
                .is_some_and(|b| b.is_ascii_alphabetic() || matches!(b, b'!' | b'?'))
            {
                let Some(end) = tag_end(tag) else {
                    for word in s.split_whitespace() {
                        if space && !out.is_empty() {
                            out.push(' ');
                        }
                        out.push_str(word);
                        space = true;
                    }
                    break;
                };
                let name = &tag[..tag
                    .bytes()
                    .take_while(|b| !b.is_ascii_whitespace() && !matches!(b, b'/' | b'>'))
                    .count()];
                hidden = ["script", "style", "noscript"]
                    .into_iter()
                    .find(|raw| name.eq_ignore_ascii_case(raw));
                s = &tag[end..];
                space = true;
                continue;
            }
        }
        let (c, n) = s
            .strip_prefix('&')
            .and_then(entity)
            .map(|(c, n)| (c, n + 1))
            .unwrap_or_else(|| {
                let c = s.chars().next().unwrap();
                (c, c.len_utf8())
            });
        s = &s[n..];
        if c.is_whitespace() {
            space = true;
        } else {
            if space && !out.is_empty() {
                out.push(' ');
            }
            space = false;
            out.push(c);
        }
    }
    out
}
#[derive(Default, Debug, PartialEq, Eq)]
pub struct MfmEntities {
    pub mentions: Vec<String>,
    pub hashtags: Vec<String>,
    pub emojis: Vec<String>,
    pub urls: Vec<String>,
}
fn word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}
pub fn extract_mfm_entities(text: &str) -> MfmEntities {
    let mut entities = MfmEntities::default();
    let mut seen = HashSet::new();
    let mut s = text;
    let mut delimiter = 0;
    while !s.is_empty() {
        if s.starts_with('`') {
            let run = s.bytes().take_while(|&b| b == b'`').count();
            if delimiter == 0 {
                delimiter = run;
            } else if run == delimiter {
                delimiter = 0;
            }
            s = &s[run..];
            continue;
        }
        let c = s.chars().next().unwrap();
        if delimiter != 0 {
            s = &s[c.len_utf8()..];
            continue;
        }
        let tail = &s[c.len_utf8()..];
        let (n, list) = match c {
            '@' => {
                let user = tail.bytes().take_while(|&b| word(b) || b == b'-').count();
                if user == 0 {
                    s = tail;
                    continue;
                }
                let mut n = user + 1;
                if let Some(host) = s[n..].strip_prefix('@') {
                    let len = host
                        .bytes()
                        .take_while(|&b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
                        .count();
                    let host = host[..len].trim_end_matches(['.', '-']);
                    if !host.is_empty() {
                        n += 1 + host.len();
                    }
                }
                (n, &mut entities.mentions)
            }
            '#' => {
                let n = tail
                    .char_indices()
                    .find(|(_, c)| !c.is_alphanumeric() && *c != '_')
                    .map_or(tail.len(), |(i, _)| i);
                if n == 0 {
                    s = tail;
                    continue;
                }
                (1 + n, &mut entities.hashtags)
            }
            ':' => {
                let n = tail.bytes().take_while(|&b| word(b)).count();
                if n == 0 || tail.as_bytes().get(n) != Some(&b':') {
                    s = tail;
                    continue;
                }
                (2 + n, &mut entities.emojis)
            }
            'h' if s.starts_with("http://") || s.starts_with("https://") => {
                let end = s
                    .find(|c: char| c.is_whitespace() || matches!(c, '<' | '>' | '"' | '\'' | '`'))
                    .unwrap_or(s.len());
                let url = s[..end].trim_end_matches(['.', ',', '!', '?', ';', ':']);
                if url.ends_with("//") {
                    s = &s[end..];
                    continue;
                }
                (url.len(), &mut entities.urls)
            }
            _ => {
                s = tail;
                continue;
            }
        };
        let value = &s[..n];
        if seen.insert(value) {
            list.push(value.to_owned());
        }
        s = &s[n..];
    }
    entities
}
#[test]
fn markup() {
    assert_eq!(
        html_to_plain_text(
            "<p title='a>b'>A&nbsp;&amp; &#x1f600;</p><ScRiPt>if (a < b) '</scripture>'</SCRIPT > B"
        ),
        "A & 😀 B"
    );
    let t = extract_mfm_entities(
        "@u@site.tld #营地 :camp: @u@site.tld `#no` ```@no``` https://site/#x.",
    );
    assert_eq!(t.mentions, ["@u@site.tld"]);
    assert_eq!(t.hashtags, ["#营地"]);
    assert_eq!(t.emojis, [":camp:"]);
    assert_eq!(t.urls, ["https://site/#x"]);
}

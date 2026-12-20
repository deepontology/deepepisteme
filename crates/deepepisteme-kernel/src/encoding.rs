//! kernel/encoding: double-encoding detector.
//!
//! A run of suspect characters that cp1252-encodes to bytes which are valid
//! UTF-8 and which re-corrupts (utf8 -> cp1252 chars) back to the exact same
//! run is the residue of double-encoding. Legitimate French never survives
//! the transform because its cp1252 bytes are not valid UTF-8.

use serde::{Deserialize, Serialize};

/// cp1252 code points for bytes 0x80-0x9F (Latin-1 maps the rest identically).
const CP1252_MAP: [(char, u8); 27] = [
    ('\u{20AC}', 0x80), // euro sign
    ('\u{201A}', 0x82), // single low quote
    ('\u{0192}', 0x83), // florin
    ('\u{201E}', 0x84), // double low quote
    ('\u{2026}', 0x85), // horizontal ellipsis
    ('\u{2020}', 0x86), // dagger
    ('\u{2021}', 0x87), // double dagger
    ('\u{02C6}', 0x88), // modifier circumflex
    ('\u{2030}', 0x89), // per mille
    ('\u{0160}', 0x8A), // S caron
    ('\u{2039}', 0x8B), // single left guillemet
    ('\u{0152}', 0x8C), // OE ligature
    ('\u{017D}', 0x8E), // Z caron
    ('\u{2018}', 0x91), // left single quote
    ('\u{2019}', 0x92), // right single quote
    ('\u{201C}', 0x93), // left double quote
    ('\u{201D}', 0x94), // right double quote
    ('\u{2022}', 0x95), // bullet
    ('\u{2013}', 0x96), // en dash
    ('\u{2014}', 0x97), // em dash
    ('\u{02DC}', 0x98), // small tilde
    ('\u{2122}', 0x99), // trademark
    ('\u{0161}', 0x9A), // s caron
    ('\u{203A}', 0x9B), // single right guillemet
    ('\u{0153}', 0x9C), // oe ligature
    ('\u{017E}', 0x9E), // z caron
    ('\u{0178}', 0x9F), // Y diaeresis
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EncodingCheck {
    pub found: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

fn is_suspect(ch: char) -> bool {
    let c = ch as u32;
    (0x80..=0xFF).contains(&c) || CP1252_MAP.iter().any(|(cp, _)| *cp == ch)
}

fn to_cp1252_byte(ch: char) -> Option<u8> {
    let c = ch as u32;
    if c < 0x80 || (0xA0..=0xFF).contains(&c) {
        return u8::try_from(c).ok();
    }
    CP1252_MAP.iter().find(|(cp, _)| *cp == ch).map(|(_, b)| *b)
}

fn from_cp1252_byte(b: u8) -> Option<char> {
    if !(0x80..0xA0).contains(&b) {
        return char::from_u32(u32::from(b));
    }
    CP1252_MAP
        .iter()
        .find(|(_, byte)| *byte == b)
        .map(|(cp, _)| *cp)
}

/// True when the text contains a multi-character run that is the residue of
/// double-encoding. Single Latin-1 characters (é, §, middle dot) are normal
/// and pass; a run of suspect characters that cp1252-decodes to valid,
/// different UTF-8 is corruption by construction.
pub fn has_double_encoding(text: &str) -> EncodingCheck {
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if !is_suspect(chars[i]) {
            i += 1;
            continue;
        }
        let start = i;
        while i < chars.len() && is_suspect(chars[i]) {
            i += 1;
        }
        if i - start < 2 {
            continue;
        }
        let run: String = chars[start..i].iter().collect();
        let mut bytes: Vec<u8> = Vec::with_capacity(i - start);
        let mut convertible = true;
        for ch in &chars[start..i] {
            match to_cp1252_byte(*ch) {
                Some(b) => bytes.push(b),
                None => {
                    convertible = false;
                    break;
                }
            }
        }
        if !convertible {
            continue;
        }
        let decoded = match std::str::from_utf8(&bytes) {
            Ok(decoded) => decoded,
            Err(_) => continue,
        };
        // Round-trip guard: re-corrupting the decoded text must reproduce the run.
        let mut back = String::with_capacity(run.len());
        let mut round_trips = true;
        for &b in decoded.as_bytes() {
            match from_cp1252_byte(b) {
                Some(c) => back.push(c),
                None => {
                    round_trips = false;
                    break;
                }
            }
        }
        if round_trips && back == run {
            let codepoints: Vec<String> = chars[start..i]
                .iter()
                .map(|c| format!("U+{:X}", *c as u32))
                .collect();
            // Serializing a &str cannot fail; the empty fallback is unreachable.
            let decoded_json: String = serde_json::to_string(decoded).unwrap_or_default();
            return EncodingCheck {
                found: true,
                detail: Some(format!(
                    "\"{}\" ({}) decodes to {}",
                    run,
                    codepoints.join(" "),
                    decoded_json
                )),
            };
        }
    }
    EncodingCheck {
        found: false,
        detail: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn text_from_alphabet(alphabet: &'static [char]) -> impl Strategy<Value = String> {
        prop::collection::vec(any::<usize>(), 0..48usize).prop_map(move |indices| {
            if alphabet.is_empty() {
                return String::new();
            }
            indices
                .iter()
                .map(|i| alphabet[*i % alphabet.len()])
                .collect()
        })
    }

    fn english_strategy() -> impl Strategy<Value = String> {
        text_from_alphabet(&[
            'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o', 'p', 'q',
            'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H',
            'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y',
            'Z', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', ' ', '.', ',', ';', ':', '!',
            '?', '\'', '-', '(', ')',
        ])
    }

    fn french_strategy() -> impl Strategy<Value = String> {
        // Every accented letter here is U+00C0..=U+00FF, so its cp1252 byte is
        // >= 0xC0 and can never form valid UTF-8 with a neighbour.
        text_from_alphabet(&[
            'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o', 'p', 'q',
            'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H',
            'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y',
            'Z', ' ', '.', ',', ';', ':', '!', '?', '\'', '-', '\u{00E0}', '\u{00E2}', '\u{00E4}',
            '\u{00E9}', '\u{00E8}', '\u{00EA}', '\u{00EB}', '\u{00EE}', '\u{00EF}', '\u{00F4}',
            '\u{00F6}', '\u{00F9}', '\u{00FB}', '\u{00FC}', '\u{00FF}', '\u{00E7}', '\u{00C0}',
            '\u{00C2}', '\u{00C4}', '\u{00C9}', '\u{00C8}', '\u{00CA}', '\u{00CB}', '\u{00CE}',
            '\u{00CF}', '\u{00D4}', '\u{00D6}', '\u{00D9}', '\u{00DB}', '\u{00DC}', '\u{00E7}',
        ])
    }

    fn arabic_strategy() -> impl Strategy<Value = String> {
        prop::collection::vec(0x0600u32..=0x06FFu32, 0..48).prop_map(|points| {
            points
                .iter()
                .map(|&p| char::from_u32(p).unwrap_or('\u{0600}'))
                .collect()
        })
    }

    #[test]
    fn clean_english_passes() {
        let result = has_double_encoding("The quick brown fox jumps over the lazy dog.");
        assert!(!result.found);
        assert_eq!(result.detail, None);
    }

    #[test]
    fn clean_french_passes() {
        assert!(
            !has_double_encoding("Créé à Âme, âgé de dix ans, il a résumé la situation.").found
        );
    }

    #[test]
    fn clean_arabic_passes() {
        assert!(
            !has_double_encoding("تونس مدينة قديمة على البحر المتوسط، أسسها الفينيقيون.").found
        );
    }

    #[test]
    fn single_accented_characters_pass() {
        assert!(!has_double_encoding("déjà vu, piñata, façade, naïve").found);
    }

    #[test]
    fn empty_text_passes() {
        assert!(!has_double_encoding("").found);
    }

    #[test]
    fn quoted_text_passes() {
        assert!(!has_double_encoding("He said \u{201C}hello\u{201D} loudly for \u{20AC}5.").found);
    }

    #[test]
    fn repeated_curly_quotes_pass() {
        assert!(!has_double_encoding("\u{201D}\u{201D}").found);
    }

    #[test]
    fn mojibake_is_found_with_exact_detail() {
        // UTF-8 bytes for "é" (0xC3 0xA9) read as cp1252 are Ã© (U+00C3 U+00A9).
        let result = has_double_encoding("Le caf\u{00C3}\u{00A9} est ferm\u{00C3}\u{00A9}.");
        assert!(result.found);
        assert_eq!(
            result.detail.as_deref(),
            Some("\"Ã©\" (U+C3 U+A9) decodes to \"é\"")
        );
    }

    #[test]
    fn escaped_mojibake_run_is_found() {
        let result = has_double_encoding("caf\u{00C3}\u{00A9} au lait");
        assert!(result.found);
        assert!(result.detail.is_some());
    }

    #[test]
    fn repeated_mojibake_is_found_once_with_detail() {
        let result = has_double_encoding("r\u{00C3}\u{00A9}sum\u{00C3}\u{00A9}");
        assert!(result.found);
        assert!(result.detail.is_some());
    }

    #[test]
    fn cp1252_punctuation_mojibake_is_found() {
        // U+2019 ("’") as UTF-8 bytes E2 80 99 read as cp1252: â € ™.
        let result = has_double_encoding("\u{00E2}\u{20AC}\u{2122}");
        assert!(result.found);
        match result.detail.as_deref() {
            Some(detail) => assert!(detail.contains('\u{2019}')),
            None => panic!("expected a detail string"),
        }
    }

    proptest! {
        #[test]
        fn clean_english_never_flagged(text in english_strategy()) {
            prop_assert!(!has_double_encoding(&text).found);
        }

        #[test]
        fn clean_french_never_flagged(text in french_strategy()) {
            prop_assert!(!has_double_encoding(&text).found);
        }

        #[test]
        fn clean_arabic_never_flagged(text in arabic_strategy()) {
            prop_assert!(!has_double_encoding(&text).found);
        }
    }
}

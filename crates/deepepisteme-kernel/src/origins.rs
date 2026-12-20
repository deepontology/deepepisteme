//! kernel/origins: independent-origin counting.
//!
//! Only the first lineage step of an evidence entry counts as the origin.
//! Publisher names are normalised (case, accents, punctuation) and the origin
//! URL host is a second identity key; two entries merge when they share
//! either key, and merges are transitive. The count is `None` when no
//! evidence carries a determinable origin; it is never `Some(0)`.

use std::collections::HashSet;
use std::sync::OnceLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use unicode_normalization::UnicodeNormalization;

/// One lineage step: the originating report first, then each republisher.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LineageStep {
    pub publisher: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

/// The shape `count_origins` needs from an evidence entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EvidenceLike {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lineage: Option<Vec<LineageStep>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OriginClass {
    Encyclopedia,
    Other,
}

#[derive(Debug, Clone)]
pub struct OriginRule {
    /// Publisher spelling, or the family of spellings it stands for.
    pub pattern: Regex,
    /// The origin id two spellings of the same outlet collapse to.
    pub origin: String,
    pub class: OriginClass,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OriginMatch {
    pub origin: String,
    pub class: OriginClass,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RestsOnResult {
    #[serde(rename = "restsOnOrigins")]
    pub rests_on_origins: usize,
    #[serde(rename = "encyclopediaOnly")]
    pub encyclopedia_only: bool,
}

/// Casefold, strip diacritics and punctuation. "Tunis Afrique Presse (TAP)" and
/// "tunis-afrique presse" land on the same key.
pub fn normalise_publisher(publisher: &str) -> String {
    let stripped: String = publisher
        .nfd()
        .filter(|c| !('\u{0300}'..='\u{036F}').contains(c))
        .collect();
    let expanded = stripped.replace('&', " and ");
    let lowered = expanded.to_lowercase();
    let mut out = String::with_capacity(lowered.len());
    let mut pending_space = false;
    for ch in lowered.chars() {
        if ch.is_ascii_alphanumeric() {
            if pending_space && !out.is_empty() {
                out.push(' ');
            }
            pending_space = false;
            out.push(ch);
        } else {
            pending_space = true;
        }
    }
    out
}

/// Host identity for an origin URL, reconstructing WHATWG `URL.host`:
/// the host string lowercased, plus `:port` when a non-default port is
/// explicit (`Url::port` is `None` for absent or default ports). A leading
/// `www.` is stripped. Archive hosts are ignored: a capture URL says nothing
/// about who the publisher is.
pub fn origin_host(url: Option<&str>) -> String {
    let url = match url {
        Some(url) => url,
        None => return String::new(),
    };
    let parsed = match url::Url::parse(url) {
        Ok(parsed) => parsed,
        Err(_) => return String::new(),
    };
    let host = match parsed.host_str() {
        Some(host) => host,
        None => return String::new(),
    };
    let mut host = host.to_lowercase();
    if let Some(port) = parsed.port() {
        host.push(':');
        host.push_str(&port.to_string());
    }
    if let Some(stripped) = host.strip_prefix("www.") {
        host = stripped.to_string();
    }
    match host.as_str() {
        "web.archive.org" | "archive.org" | "archive.ph" | "perma.cc" => String::new(),
        _ => host,
    }
}

/// Count independent origins behind a record's evidence. Each evidence entry
/// contributes its first lineage step; entries without a lineage contribute
/// nothing. Two entries belong to the same origin when their normalised
/// publisher or their host matches, and groups merge transitively.
pub fn count_origins(evidence: Option<&[EvidenceLike]>) -> Option<usize> {
    let evidence = match evidence {
        Some(items) if !items.is_empty() => items,
        _ => return None,
    };
    struct Group {
        publishers: HashSet<String>,
        hosts: HashSet<String>,
    }
    let mut groups: Vec<Group> = Vec::new();
    for entry in evidence {
        let origin = match entry.lineage.as_ref().and_then(|steps| steps.first()) {
            Some(step) => step,
            None => continue,
        };
        let publisher = normalise_publisher(&origin.publisher);
        let host = origin_host(origin.url.as_deref());
        if publisher.is_empty() && host.is_empty() {
            continue;
        }
        let shares_publisher =
            !publisher.is_empty() && groups.iter().any(|g| g.publishers.contains(&publisher));
        let shares_host = !host.is_empty() && groups.iter().any(|g| g.hosts.contains(&host));
        if !shares_publisher && !shares_host {
            let mut publishers = HashSet::new();
            if !publisher.is_empty() {
                publishers.insert(publisher);
            }
            let mut hosts = HashSet::new();
            if !host.is_empty() {
                hosts.insert(host);
            }
            groups.push(Group { publishers, hosts });
            continue;
        }
        let matching: Vec<usize> = groups
            .iter()
            .enumerate()
            .filter(|(_, g)| {
                (shares_publisher && g.publishers.contains(&publisher))
                    || (shares_host && g.hosts.contains(&host))
            })
            .map(|(index, _)| index)
            .collect();
        let keep = match matching.first() {
            Some(&index) => index,
            None => continue, // unreachable: a share was found above
        };
        if !publisher.is_empty() {
            groups[keep].publishers.insert(publisher);
        }
        if !host.is_empty() {
            groups[keep].hosts.insert(host);
        }
        for &index in matching.iter().skip(1).rev() {
            let merged = groups.remove(index);
            groups[keep].publishers.extend(merged.publishers);
            groups[keep].hosts.extend(merged.hosts);
        }
    }
    if groups.is_empty() {
        None
    } else {
        Some(groups.len())
    }
}

/// Count evidence entries that carry a determinable first lineage step: one
/// whose normalised publisher or origin host is non-empty. Later lineage steps
/// never add an entry, matching [`count_origins`].
pub fn count_lineage_entries(evidence: Option<&[EvidenceLike]>) -> usize {
    let Some(items) = evidence else {
        return 0;
    };
    let mut count = 0usize;
    for entry in items {
        let Some(origin) = entry.lineage.as_ref().and_then(|steps| steps.first()) else {
            continue;
        };
        let publisher = normalise_publisher(&origin.publisher);
        let host = origin_host(origin.url.as_deref());
        if !publisher.is_empty() || !host.is_empty() {
            count += 1;
        }
    }
    count
}

static DEFAULT_RULES: OnceLock<Vec<OriginRule>> = OnceLock::new();

/// The default encyclopedia rules: every encyclopedia publisher spelling in
/// the graph, one row per origin. Both patterns are compile-time-known valid;
/// a rule whose pattern failed to compile would be omitted, never guessed.
pub fn default_origin_rules() -> &'static [OriginRule] {
    DEFAULT_RULES
        .get_or_init(|| {
            let mut rules = Vec::new();
            if let Ok(pattern) = Regex::new(r"(?i)wikidata") {
                rules.push(OriginRule {
                    pattern,
                    origin: String::from("wikidata"),
                    class: OriginClass::Encyclopedia,
                });
            }
            if let Ok(pattern) = Regex::new(r"(?i)wikip[eé]dia|ويكيبيد") {
                rules.push(OriginRule {
                    pattern,
                    origin: String::from("wikipedia"),
                    class: OriginClass::Encyclopedia,
                });
            }
            rules
        })
        .as_slice()
}

/// Resolve one publisher string. An unmapped publisher is its own origin: the
/// literal string is the identity.
pub fn origin_of(publisher: &str, rules: &[OriginRule]) -> OriginMatch {
    for rule in rules {
        if rule.pattern.is_match(publisher) {
            return OriginMatch {
                origin: rule.origin.clone(),
                class: rule.class,
            };
        }
    }
    OriginMatch {
        origin: publisher.to_string(),
        class: OriginClass::Other,
    }
}

pub fn origin_of_default(publisher: &str) -> OriginMatch {
    origin_of(publisher, default_origin_rules())
}

/// Derive the two fields on a record from the publishers of the sources it
/// cites. `None` when the record cites nothing, so no absent field is ever
/// emitted as zero. `encyclopedia_only` is true only when there is at least
/// one source and every one of them is an encyclopedia.
pub fn rests_on(publishers: &[&str], rules: &[OriginRule]) -> Option<RestsOnResult> {
    if publishers.is_empty() {
        return None;
    }
    let mut origins: HashSet<String> = HashSet::new();
    let mut encyclopedia_only = true;
    for publisher in publishers {
        let found = origin_of(publisher, rules);
        if found.class != OriginClass::Encyclopedia {
            encyclopedia_only = false;
        }
        origins.insert(found.origin);
    }
    Some(RestsOnResult {
        rests_on_origins: origins.len(),
        encyclopedia_only,
    })
}

pub fn rests_on_default(publishers: &[&str]) -> Option<RestsOnResult> {
    rests_on(publishers, default_origin_rules())
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn step(publisher: &str, url: Option<&str>) -> LineageStep {
        LineageStep {
            publisher: publisher.to_string(),
            url: url.map(str::to_string),
        }
    }

    fn ev(steps: Vec<LineageStep>) -> EvidenceLike {
        EvidenceLike {
            lineage: Some(steps),
        }
    }

    fn regex(pattern: &str) -> Regex {
        match Regex::new(pattern) {
            Ok(compiled) => compiled,
            Err(error) => panic!("test pattern {pattern} failed to compile: {error}"),
        }
    }

    #[test]
    fn normalise_collapses_case_punctuation_and_spacing() {
        assert_eq!(
            normalise_publisher("Tunis Afrique Presse (TAP)"),
            normalise_publisher("tunis-afrique   presse tap")
        );
    }

    #[test]
    fn normalise_strips_accents() {
        assert_eq!(normalise_publisher("Wikipédia"), "wikipedia");
    }

    #[test]
    fn normalise_expands_ampersand() {
        assert_eq!(
            normalise_publisher("Research & Policy!"),
            "research and policy"
        );
    }

    #[test]
    fn normalise_accented_and_plain_spellings_agree() {
        assert_eq!(
            normalise_publisher("Agence Françaíse"),
            normalise_publisher("agence francaise")
        );
    }

    #[test]
    fn origin_host_empty_inputs_are_empty() {
        assert_eq!(origin_host(None), "");
        assert_eq!(origin_host(Some("")), "");
    }

    #[test]
    fn origin_host_strips_www_and_lowercases() {
        assert_eq!(
            origin_host(Some("https://WWW.Example.COM/Path")),
            "example.com"
        );
    }

    #[test]
    fn origin_host_ignores_scheme_and_path() {
        assert_eq!(
            origin_host(Some("http://News.Example.org/a/b?x=1")),
            "news.example.org"
        );
    }

    #[test]
    fn origin_host_ignores_archive_hosts() {
        assert_eq!(
            origin_host(Some(
                "https://web.archive.org/web/2024/https://example.com/"
            )),
            ""
        );
        assert_eq!(origin_host(Some("https://archive.org/details/item")), "");
        assert_eq!(
            origin_host(Some("https://archive.ph/newest/https://example.com/")),
            ""
        );
        assert_eq!(origin_host(Some("https://perma.cc/ABC123")), "");
    }

    #[test]
    fn origin_host_www_archive_host_is_ignored() {
        assert_eq!(
            origin_host(Some(
                "https://www.web.archive.org/web/2024/https://example.com/"
            )),
            ""
        );
    }

    #[test]
    fn origin_host_invalid_url_is_empty() {
        assert_eq!(origin_host(Some("not a url")), "");
    }

    #[test]
    fn origin_host_keeps_non_default_port_only() {
        assert_eq!(
            origin_host(Some("https://example.com:8443/x")),
            "example.com:8443"
        );
        assert_eq!(
            origin_host(Some("https://example.com:443/x")),
            "example.com"
        );
        assert_eq!(
            origin_host(Some("http://example.com:443/x")),
            "example.com:443"
        );
    }

    #[test]
    fn origin_host_archive_host_with_port_is_not_an_archive_host() {
        assert_eq!(
            origin_host(Some(
                "https://web.archive.org:8080/web/2024/https://example.com/"
            )),
            "web.archive.org:8080"
        );
    }

    #[test]
    fn count_origins_wire_chain_collapses_to_one() {
        let wire_chain = vec![
            ev(vec![
                step("Wire News Service", Some("https://wire.example/story")),
                step("Daily One", Some("https://daily-one.example/reprint")),
                step("Daily Two", Some("https://daily-two.example/reprint")),
            ]),
            ev(vec![
                step("wire news service", Some("https://wire.example/other")),
                step("Daily Three", Some("https://daily-three.example/reprint")),
            ]),
            ev(vec![
                step("Wire News Service", Some("https://WWW.Wire.Example/third")),
                step("Daily Four", None),
            ]),
        ];
        assert_eq!(count_origins(Some(&wire_chain)), Some(1));
    }

    #[test]
    fn count_origins_distinct_first_steps_count_separately() {
        let evidence = vec![
            ev(vec![step("Alpha News", Some("https://alpha.example/1"))]),
            ev(vec![step("Beta News", Some("https://beta.example/1"))]),
        ];
        assert_eq!(count_origins(Some(&evidence)), Some(2));
    }

    #[test]
    fn count_origins_later_lineage_steps_never_add_origins() {
        let evidence = vec![ev(vec![
            step("Alpha News", None),
            step("Beta News", None),
            step("Gamma News", None),
        ])];
        assert_eq!(count_origins(Some(&evidence)), Some(1));
    }

    #[test]
    fn count_origins_renamed_outlet_on_same_host_counts_once() {
        let evidence = vec![
            ev(vec![step("Old Name", Some("https://shared.example/a"))]),
            ev(vec![step("New Name", Some("https://shared.example/b"))]),
        ];
        assert_eq!(count_origins(Some(&evidence)), Some(1));
    }

    #[test]
    fn count_origins_accented_spellings_count_once() {
        let evidence = vec![
            ev(vec![step("Agence Françaíse", None)]),
            ev(vec![step("agence francaise", None)]),
        ];
        assert_eq!(count_origins(Some(&evidence)), Some(1));
    }

    #[test]
    fn count_origins_merges_are_transitive() {
        // A shares its host with B, and B shares its publisher with C.
        let evidence = vec![
            ev(vec![step("Alpha News", Some("https://alpha.example/1"))]),
            ev(vec![step("Beta News", Some("https://alpha.example/2"))]),
            ev(vec![step("Beta News", Some("https://beta.example/1"))]),
        ];
        assert_eq!(count_origins(Some(&evidence)), Some(1));
    }

    #[test]
    fn count_origins_archive_hosts_do_not_merge() {
        let evidence = vec![
            ev(vec![step(
                "Alpha News",
                Some("https://web.archive.org/web/2024/https://alpha.example/"),
            )]),
            ev(vec![step(
                "Beta News",
                Some("https://web.archive.org/web/2024/https://beta.example/"),
            )]),
        ];
        assert_eq!(count_origins(Some(&evidence)), Some(2));
    }

    #[test]
    fn count_origins_undefined_cases_are_none() {
        assert_eq!(count_origins(None), None);
        assert_eq!(count_origins(Some(&[])), None);
        assert_eq!(count_origins(Some(&[EvidenceLike { lineage: None }])), None);
        assert_eq!(
            count_origins(Some(&[ev(vec![step(
                "",
                Some("https://archive.org/details/x")
            )])])),
            None
        );
    }

    #[test]
    fn count_origins_entries_without_lineage_do_not_hide_real_origins() {
        let evidence = vec![
            EvidenceLike { lineage: None },
            ev(vec![step("Alpha News", None)]),
        ];
        assert_eq!(count_origins(Some(&evidence)), Some(1));
    }

    #[test]
    fn count_lineage_entries_counts_only_determinable_first_steps() {
        assert_eq!(count_lineage_entries(None), 0);
        assert_eq!(count_lineage_entries(Some(&[])), 0);
        assert_eq!(
            count_lineage_entries(Some(&[
                EvidenceLike { lineage: None },
                ev(vec![]),
                ev(vec![step("", None)]),
                ev(vec![step("", Some("https://archive.org/details/x"))]),
                ev(vec![
                    step("", None),
                    step("Later News", Some("https://later.example/1")),
                ]),
            ])),
            0
        );

        let wire_chain = vec![
            ev(vec![
                step("Wire News Service", Some("https://wire.example/story")),
                step("Daily One", None),
            ]),
            ev(vec![step("wire news service", Some("https://wire.example/other"))]),
            ev(vec![step("Wire-News Service", None)]),
            ev(vec![step("", Some("https://wire.example/third"))]),
            ev(vec![
                step("Beta News", Some("https://beta.example/1")),
                step("Gamma", None),
            ]),
            EvidenceLike { lineage: None },
        ];
        assert_eq!(count_lineage_entries(Some(&wire_chain)), 5);
    }

    #[test]
    fn default_rules_are_two_encyclopedia_rules() {
        let rules = default_origin_rules();
        assert_eq!(rules.len(), 2);
        assert_eq!(
            origin_of_default("Wikipedia").class,
            OriginClass::Encyclopedia
        );
        assert_eq!(
            origin_of_default("Wikidata").class,
            OriginClass::Encyclopedia
        );
    }

    #[test]
    fn origin_of_wikipedia_spellings_collapse() {
        for publisher in [
            "Wikipedia",
            "Wikipedia (FR)",
            "Wikipédia",
            "Wikipédia (français)",
            "French Wikipedia",
        ] {
            let found = origin_of_default(publisher);
            assert_eq!(found.origin, "wikipedia", "publisher: {publisher}");
            assert_eq!(
                found.class,
                OriginClass::Encyclopedia,
                "publisher: {publisher}"
            );
        }
    }

    #[test]
    fn origin_of_arabic_spelling_collapses() {
        let found = origin_of_default("ويكيبيديا (العربية)");
        assert_eq!(found.origin, "wikipedia");
        assert_eq!(found.class, OriginClass::Encyclopedia);
    }

    #[test]
    fn origin_of_wikidata_is_its_own_origin() {
        let found = origin_of_default("Wikidata");
        assert_eq!(found.origin, "wikidata");
        assert_eq!(found.class, OriginClass::Encyclopedia);
    }

    #[test]
    fn origin_of_unmapped_publisher_is_itself() {
        let found = origin_of_default("Reuters");
        assert_eq!(found.origin, "Reuters");
        assert_eq!(found.class, OriginClass::Other);
        assert_ne!(
            origin_of_default("Reuters").origin,
            origin_of_default("reuters").origin
        );
    }

    #[test]
    fn rests_on_no_publishers_is_none() {
        assert_eq!(rests_on_default(&[]), None);
    }

    #[test]
    fn rests_on_encyclopedia_only_collapses_to_one() {
        assert_eq!(
            rests_on_default(&["Wikipedia", "Wikipédia (fr)", "WIKIPEDIA"]),
            Some(RestsOnResult {
                rests_on_origins: 1,
                encyclopedia_only: true,
            })
        );
    }

    #[test]
    fn rests_on_wikipedia_plus_wikidata_is_two() {
        assert_eq!(
            rests_on_default(&["Wikipedia", "Wikidata"]),
            Some(RestsOnResult {
                rests_on_origins: 2,
                encyclopedia_only: true,
            })
        );
    }

    #[test]
    fn rests_on_reported_source_breaks_encyclopedia_only() {
        assert_eq!(
            rests_on_default(&["Wikipedia", "Reuters"]),
            Some(RestsOnResult {
                rests_on_origins: 2,
                encyclopedia_only: false,
            })
        );
    }

    #[test]
    fn rests_on_reported_only_is_not_encyclopedia_only() {
        assert_eq!(
            rests_on_default(&["Reuters", "Associated Press"]),
            Some(RestsOnResult {
                rests_on_origins: 2,
                encyclopedia_only: false,
            })
        );
    }

    fn custom_rules() -> Vec<OriginRule> {
        vec![
            OriginRule {
                pattern: regex(r"(?i)custompedia"),
                origin: String::from("custompedia"),
                class: OriginClass::Encyclopedia,
            },
            OriginRule {
                pattern: regex(r"(?i)wire"),
                origin: String::from("wire-extra"),
                class: OriginClass::Other,
            },
        ]
    }

    #[test]
    fn origin_of_custom_rules_apply_and_replace_defaults() {
        let custom = custom_rules();
        let custompedia = origin_of("Custompedia", &custom);
        assert_eq!(custompedia.origin, "custompedia");
        assert_eq!(custompedia.class, OriginClass::Encyclopedia);

        let wikipedia = origin_of("Wikipedia", &custom);
        assert_eq!(wikipedia.origin, "Wikipedia");
        assert_eq!(wikipedia.class, OriginClass::Other);

        let wire = origin_of("Wire News", &custom);
        assert_eq!(wire.origin, "wire-extra");
        assert_eq!(wire.class, OriginClass::Other);
    }

    #[test]
    fn origin_of_empty_rules_maps_nothing() {
        let found = origin_of("Wikipedia", &[]);
        assert_eq!(found.origin, "Wikipedia");
        assert_eq!(found.class, OriginClass::Other);
    }

    #[test]
    fn rests_on_custom_rules() {
        let custom = custom_rules();
        assert_eq!(
            rests_on(
                &["Custompedia", "My Custompedia (EN)", "custompedia"],
                &custom
            ),
            Some(RestsOnResult {
                rests_on_origins: 1,
                encyclopedia_only: true,
            })
        );
        assert_eq!(
            rests_on(&["Custompedia", "Wire News"], &custom),
            Some(RestsOnResult {
                rests_on_origins: 2,
                encyclopedia_only: false,
            })
        );
        let defaults_do_not_leak = rests_on(&["Wikipedia"], &custom);
        match defaults_do_not_leak {
            Some(result) => assert!(!result.encyclopedia_only),
            None => panic!("expected a rests-on result"),
        }
    }

    fn publisher_strategy() -> impl Strategy<Value = &'static str> {
        prop_oneof![
            Just("Alpha News"),
            Just("Beta News"),
            Just("alpha news"),
            Just("Wire Service"),
            Just("Agence Française"),
            Just(""),
        ]
    }

    fn url_strategy() -> impl Strategy<Value = Option<&'static str>> {
        prop_oneof![
            Just(Some("https://alpha.example/1")),
            Just(Some("https://alpha.example/2")),
            Just(Some("https://beta.example/1")),
            Just(Some(
                "https://web.archive.org/web/2024/https://alpha.example/"
            )),
            Just(Some("https://archive.org/details/x")),
            Just(Some("not a url")),
            Just(None::<&'static str>),
        ]
    }

    fn entry_strategy() -> impl Strategy<Value = EvidenceLike> {
        prop_oneof![
            (publisher_strategy(), url_strategy()).prop_map(|(publisher, url)| EvidenceLike {
                lineage: Some(vec![LineageStep {
                    publisher: publisher.to_string(),
                    url: url.map(str::to_string),
                }]),
            }),
            (publisher_strategy(), url_strategy(), publisher_strategy()).prop_map(
                |(publisher, url, second)| EvidenceLike {
                    lineage: Some(vec![
                        LineageStep {
                            publisher: publisher.to_string(),
                            url: url.map(str::to_string),
                        },
                        LineageStep {
                            publisher: second.to_string(),
                            url: None,
                        },
                    ]),
                }
            ),
            Just(EvidenceLike { lineage: None }),
        ]
    }

    proptest! {
        #[test]
        fn count_origins_is_permutation_invariant(
            pairs in prop::collection::vec((any::<u8>(), entry_strategy()), 0..8)
        ) {
            let entries: Vec<EvidenceLike> =
                pairs.iter().map(|(_, entry)| entry.clone()).collect();
            let base = count_origins(Some(&entries));
            if let Some(count) = base {
                prop_assert!(count >= 1);
            }
            let mut reversed = entries.clone();
            reversed.reverse();
            prop_assert_eq!(count_origins(Some(&reversed)), base);

            let mut sorted = pairs.clone();
            sorted.sort_by_key(|(key, _)| *key);
            let permuted: Vec<EvidenceLike> =
                sorted.into_iter().map(|(_, entry)| entry).collect();
            prop_assert_eq!(count_origins(Some(&permuted)), base);
        }
    }
}

//! Official per-model token pricing & USD cost computation.
//!
//! Aligned with:
//! - `vm2api`'s `builtin-rates.mjs` exact Claude 5.x/4.x rates (including distinct `cache_read`,
//!   `cache_create_5m`, `cache_create_1h`, long-context `tiers`, and `fast` mode multipliers).
//! - `sub2api`'s one-click LiteLLM JSON sync (`Wei-Shaw/model-price-repo` / `BerriAI/litellm`),
//!   persisted separately in PostgreSQL (`platform_settings.pricing_synced`) with admin manual
//!   overrides taking highest precedence.

use parking_lot::RwLock;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::{Arc, OnceLock};

pub const DEFAULT_SYNC_URL: &str =
    "https://raw.githubusercontent.com/Wei-Shaw/model-price-repo/main/model_prices_and_context_window.json";

pub const FALLBACK_SYNC_URLS: &[&str] = &[
    "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json",
    "https://cdn.jsdelivr.net/gh/Wei-Shaw/model-price-repo@main/model_prices_and_context_window.json",
    "https://cdn.jsdelivr.net/gh/BerriAI/litellm@main/model_prices_and_context_window.json",
];

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PriceTier {
    /// Applies when `input + cache_read + cache_create > above_tokens`.
    pub above_tokens: u64,
    pub input_per_mtok: f64,
    pub output_per_mtok: f64,
    pub cache_read_per_mtok: f64,
    pub cache_create_5m_per_mtok: f64,
    pub cache_create_1h_per_mtok: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ModelPrice {
    pub input_per_mtok: f64,
    pub output_per_mtok: f64,
    pub cache_read_per_mtok: f64,
    pub cache_create_5m_per_mtok: f64,
    pub cache_create_1h_per_mtok: f64,
    #[serde(default)]
    pub tiers: Vec<PriceTier>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fast_multiplier: Option<f64>,
}

fn round4(v: f64) -> f64 {
    (v * 10_000.0).round() / 10_000.0
}

impl ModelPrice {
    pub fn from_base(input: f64, output: f64) -> Self {
        Self::exact(
            input,
            output,
            round4(input * 0.1),
            round4(input * 1.25),
            round4(input * 2.0),
        )
    }

    pub fn exact(input: f64, output: f64, cache_read: f64, cache_5m: f64, cache_1h: f64) -> Self {
        Self {
            input_per_mtok: input,
            output_per_mtok: output,
            cache_read_per_mtok: cache_read,
            cache_create_5m_per_mtok: cache_5m,
            cache_create_1h_per_mtok: cache_1h,
            tiers: Vec::new(),
            fast_multiplier: None,
        }
    }

    pub fn with_fast(mut self, mult: f64) -> Self {
        self.fast_multiplier = Some(mult);
        self
    }

    pub fn with_tier(mut self, tier: PriceTier) -> Self {
        self.tiers.push(tier);
        self.tiers.sort_by_key(|t| t.above_tokens);
        self
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct PricingDiffItem {
    pub model_id: String,
    /// `"added"` | `"updated"` (unchanged models are omitted from `items`).
    pub status: String,
    pub has_override: bool,
    pub before: Option<ModelPrice>,
    pub after: ModelPrice,
}

#[derive(Clone, Debug, Serialize)]
pub struct PricingDiffPreview {
    pub source_used: String,
    pub added_count: usize,
    pub updated_count: usize,
    pub unchanged_count: usize,
    pub items: Vec<PricingDiffItem>,
}

fn approx_eq(a: f64, b: f64) -> bool {
    (a - b).abs() <= 1e-6
}

pub fn same_price(a: &ModelPrice, b: &ModelPrice) -> bool {
    if !approx_eq(a.input_per_mtok, b.input_per_mtok)
        || !approx_eq(a.output_per_mtok, b.output_per_mtok)
        || !approx_eq(a.cache_read_per_mtok, b.cache_read_per_mtok)
        || !approx_eq(a.cache_create_5m_per_mtok, b.cache_create_5m_per_mtok)
        || !approx_eq(a.cache_create_1h_per_mtok, b.cache_create_1h_per_mtok)
    {
        return false;
    }
    match (a.fast_multiplier, b.fast_multiplier) {
        (Some(x), Some(y)) if !approx_eq(x, y) => return false,
        (None, Some(_)) | (Some(_), None) => return false,
        _ => {}
    }
    if a.tiers.len() != b.tiers.len() {
        return false;
    }
    a.tiers.iter().zip(b.tiers.iter()).all(|(x, y)| {
        x.above_tokens == y.above_tokens
            && approx_eq(x.input_per_mtok, y.input_per_mtok)
            && approx_eq(x.output_per_mtok, y.output_per_mtok)
            && approx_eq(x.cache_read_per_mtok, y.cache_read_per_mtok)
            && approx_eq(x.cache_create_5m_per_mtok, y.cache_create_5m_per_mtok)
            && approx_eq(x.cache_create_1h_per_mtok, y.cache_create_1h_per_mtok)
    })
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct PricingSyncMeta {
    pub sync_url: String,
    pub proxy_url: String,
    pub source_used: String,
    pub last_synced_at_ms: Option<u64>,
    pub synced_count: usize,
}

/// Official list-price table aligned with `vm2api/legacy/node/src/lib/admin/builtin-rates.mjs`
/// plus latest `claude-opus-5-6` / `claude-sonnet-5-6` entries reported by SDK 0.3.358.
pub fn default_pricing_table() -> BTreeMap<String, ModelPrice> {
    let mut m = BTreeMap::new();
    // Claude 5.x Fable / Mythos
    m.insert("claude-fable-5-2".to_owned(), ModelPrice::exact(8.0, 40.0, 0.2, 10.0, 16.0));
    m.insert("claude-fable-5-1".to_owned(), ModelPrice::exact(10.0, 50.0, 0.25, 12.5, 20.0));
    m.insert("claude-fable-5".to_owned(), ModelPrice::exact(10.0, 50.0, 1.0, 12.5, 20.0));
    m.insert("claude-mythos-5-2".to_owned(), ModelPrice::exact(8.0, 40.0, 0.2, 10.0, 16.0));
    m.insert("claude-mythos-5-1".to_owned(), ModelPrice::exact(10.0, 50.0, 0.25, 12.5, 20.0));
    m.insert("claude-mythos-5".to_owned(), ModelPrice::exact(10.0, 50.0, 1.0, 12.5, 20.0));
    // Claude 5.x Opus
    m.insert(
        "claude-opus-5-6".to_owned(),
        ModelPrice::exact(4.0, 20.0, 0.2, 5.0, 8.0).with_fast(2.0),
    );
    m.insert(
        "claude-opus-5-5".to_owned(),
        ModelPrice::exact(4.0, 20.0, 0.2, 5.0, 8.0).with_fast(2.0),
    );
    m.insert(
        "claude-opus-5".to_owned(),
        ModelPrice::exact(5.0, 25.0, 0.5, 6.25, 10.0).with_fast(2.0),
    );
    // Claude 5.x Sonnet
    m.insert("claude-sonnet-5-6".to_owned(), ModelPrice::exact(2.0, 10.0, 0.1, 2.5, 4.0));
    m.insert("claude-sonnet-5-5".to_owned(), ModelPrice::exact(2.0, 10.0, 0.1, 2.5, 4.0));
    m.insert("claude-sonnet-5".to_owned(), ModelPrice::exact(2.0, 10.0, 0.2, 2.5, 4.0));
    // Claude 5.5 Haiku (with >100k long-context tier = 5×)
    m.insert(
        "claude-haiku-5-5".to_owned(),
        ModelPrice::exact(0.10, 0.50, 0.01, 0.125, 0.20).with_tier(PriceTier {
            above_tokens: 100_000,
            input_per_mtok: 0.50,
            output_per_mtok: 2.50,
            cache_read_per_mtok: 0.05,
            cache_create_5m_per_mtok: 0.625,
            cache_create_1h_per_mtok: 1.00,
        }),
    );
    // Claude 4.x
    m.insert(
        "claude-opus-4-8".to_owned(),
        ModelPrice::exact(5.0, 25.0, 0.5, 6.25, 10.0).with_fast(2.0),
    );
    m.insert("claude-opus-4-7".to_owned(), ModelPrice::exact(5.0, 25.0, 0.5, 6.25, 10.0));
    m.insert("claude-opus-4-6".to_owned(), ModelPrice::exact(5.0, 25.0, 0.5, 6.25, 10.0));
    m.insert("claude-opus-4-5".to_owned(), ModelPrice::exact(5.0, 25.0, 0.5, 6.25, 10.0));
    m.insert("claude-opus-4-1".to_owned(), ModelPrice::exact(15.0, 75.0, 1.5, 18.75, 30.0));
    m.insert("claude-opus-4-0".to_owned(), ModelPrice::exact(15.0, 75.0, 1.5, 18.75, 30.0));
    m.insert("claude-sonnet-4-6".to_owned(), ModelPrice::exact(3.0, 15.0, 0.3, 3.75, 6.0));
    m.insert("claude-sonnet-4-5".to_owned(), ModelPrice::exact(3.0, 15.0, 0.3, 3.75, 6.0));
    m.insert("claude-sonnet-4".to_owned(), ModelPrice::exact(3.0, 15.0, 0.3, 3.75, 6.0));
    m.insert("claude-haiku-4-5".to_owned(), ModelPrice::exact(1.0, 5.0, 0.1, 1.25, 2.0));
    m
}

pub fn parse_price_from_description(desc: &str) -> Option<ModelPrice> {
    static BASE_RE: OnceLock<Regex> = OnceLock::new();
    static TIER_RE: OnceLock<Regex> = OnceLock::new();
    let re = BASE_RE.get_or_init(|| {
        Regex::new(r"\$(\d+(?:\.\d+)?)\s*/\s*\$(\d+(?:\.\d+)?)\s*per\s*[Mm][Tt]ok").unwrap()
    });
    let caps = re.captures(desc)?;
    let input: f64 = caps.get(1)?.as_str().parse().ok()?;
    let output: f64 = caps.get(2)?.as_str().parse().ok()?;
    let mut price = ModelPrice::from_base(input, output);

    let tier_re = TIER_RE.get_or_init(|| {
        Regex::new(r"\$(\d+(?:\.\d+)?)\s*/\s*\$(\d+(?:\.\d+)?)\s*for\s*prompts\s*over\s*(\d+)k").unwrap()
    });
    if let Some(tc) = tier_re.captures(desc)
        && let (Ok(ti), Ok(to), Ok(tk)) = (
            tc[1].parse::<f64>(),
            tc[2].parse::<f64>(),
            tc[3].parse::<u64>(),
        )
    {
        price = price.with_tier(PriceTier {
            above_tokens: tk * 1_000,
            input_per_mtok: ti,
            output_per_mtok: to,
            cache_read_per_mtok: round4(ti * 0.1),
            cache_create_5m_per_mtok: round4(ti * 1.25),
            cache_create_1h_per_mtok: round4(ti * 2.0),
        });
    }
    Some(price)
}

/// Parse LiteLLM / `sub2api` `model_prices_and_context_window.json` into Claude `ModelPrice` rows.
/// Captures exact `cache_read`, `cache_5m`, `cache_1h`, long-context `*_above_<N>k_tokens` tiers,
/// and `fast` mode multipliers.
pub fn parse_litellm_pricing_json(root: &Value) -> BTreeMap<String, ModelPrice> {
    static ABOVE_RE: OnceLock<Regex> = OnceLock::new();
    let above_re = ABOVE_RE.get_or_init(|| {
        Regex::new(r"^(input|output)_cost_per_token_above_(\d+)k_tokens$").unwrap()
    });

    let mut out = BTreeMap::new();
    let Some(obj) = root.as_object() else {
        return out;
    };

    for (raw_key, val) in obj {
        let key_lower = raw_key.trim().to_lowercase();
        if !key_lower.starts_with("claude-") || key_lower.contains('/') || key_lower.contains(':') {
            continue;
        }
        let Some(entry) = val.as_object() else {
            continue;
        };
        let Some(in_per_tok) = entry.get("input_cost_per_token").and_then(Value::as_f64) else {
            continue;
        };
        let Some(out_per_tok) = entry.get("output_cost_per_token").and_then(Value::as_f64) else {
            continue;
        };
        if in_per_tok <= 0.0 && out_per_tok <= 0.0 {
            continue;
        }

        let input = round4(in_per_tok * 1_000_000.0);
        let output = round4(out_per_tok * 1_000_000.0);
        let cache_read = entry
            .get("cache_read_input_token_cost")
            .and_then(Value::as_f64)
            .map(|v| round4(v * 1_000_000.0))
            .unwrap_or_else(|| round4(input * 0.1));
        let cache_5m = entry
            .get("cache_creation_input_token_cost")
            .and_then(Value::as_f64)
            .map(|v| round4(v * 1_000_000.0))
            .unwrap_or_else(|| round4(input * 1.25));
        let cache_1h = entry
            .get("cache_creation_input_token_cost_above_1hr")
            .and_then(Value::as_f64)
            .map(|v| round4(v * 1_000_000.0))
            .unwrap_or_else(|| round4(input * 2.0));

        let mut price = ModelPrice::exact(input, output, cache_read, cache_5m, cache_1h);

        // Extract long-context tiers (`*_above_<N>k_tokens`).
        let mut thresholds: std::collections::BTreeSet<u64> = std::collections::BTreeSet::new();
        for k in entry.keys() {
            if let Some(caps) = above_re.captures(k)
                && let Ok(n) = caps[2].parse::<u64>()
            {
                thresholds.insert(n);
            }
        }
        for n in thresholds {
            let ti = entry
                .get(&format!("input_cost_per_token_above_{n}k_tokens"))
                .and_then(Value::as_f64)
                .map(|v| round4(v * 1_000_000.0))
                .unwrap_or(input);
            let to = entry
                .get(&format!("output_cost_per_token_above_{n}k_tokens"))
                .and_then(Value::as_f64)
                .map(|v| round4(v * 1_000_000.0))
                .unwrap_or(output);
            let tr = entry
                .get(&format!("cache_read_input_token_cost_above_{n}k_tokens"))
                .and_then(Value::as_f64)
                .map(|v| round4(v * 1_000_000.0))
                .unwrap_or_else(|| round4(ti * (cache_read / input.max(1e-9))));
            let t5 = entry
                .get(&format!("cache_creation_input_token_cost_above_{n}k_tokens"))
                .and_then(Value::as_f64)
                .map(|v| round4(v * 1_000_000.0))
                .unwrap_or_else(|| round4(ti * 1.25));
            let t1 = entry
                .get(&format!("cache_creation_input_token_cost_above_1hr_above_{n}k_tokens"))
                .and_then(Value::as_f64)
                .map(|v| round4(v * 1_000_000.0))
                .unwrap_or_else(|| round4(ti * 2.0));
            price = price.with_tier(PriceTier {
                above_tokens: n * 1_000,
                input_per_mtok: ti,
                output_per_mtok: to,
                cache_read_per_mtok: tr,
                cache_create_5m_per_mtok: t5,
                cache_create_1h_per_mtok: t1,
            });
        }

        // Fast / priority multiplier (when published).
        if let Some(fast) = val
            .pointer("/provider_specific_entry/fast")
            .and_then(Value::as_f64)
            .filter(|v| *v > 1.0)
        {
            price.fast_multiplier = Some(fast);
        } else if let Some(pri_in) = entry.get("input_cost_per_token_priority").and_then(Value::as_f64)
            && in_per_tok > 0.0
            && pri_in > in_per_tok
        {
            price.fast_multiplier = Some(round4(pri_in / in_per_tok));
        }

        out.insert(key_lower, price);
    }

    out
}

#[derive(Clone)]
pub struct PricingStore {
    overrides: Arc<RwLock<BTreeMap<String, ModelPrice>>>,
    synced: Arc<RwLock<BTreeMap<String, ModelPrice>>>,
    discovered: Arc<RwLock<BTreeMap<String, ModelPrice>>>,
    meta: Arc<RwLock<PricingSyncMeta>>,
}

impl Default for PricingStore {
    fn default() -> Self {
        Self::new(BTreeMap::new())
    }
}

impl PricingStore {
    pub fn new(initial_overrides: BTreeMap<String, ModelPrice>) -> Self {
        Self {
            overrides: Arc::new(RwLock::new(initial_overrides)),
            synced: Arc::new(RwLock::new(BTreeMap::new())),
            discovered: Arc::new(RwLock::new(BTreeMap::new())),
            meta: Arc::new(RwLock::new(PricingSyncMeta {
                sync_url: DEFAULT_SYNC_URL.to_owned(),
                ..Default::default()
            })),
        }
    }

    pub fn set_synced(&self, next: BTreeMap<String, ModelPrice>, meta: PricingSyncMeta) {
        *self.synced.write() = next;
        *self.meta.write() = meta;
    }

    pub fn merge_synced(
        &self,
        entries: BTreeMap<String, ModelPrice>,
        meta: PricingSyncMeta,
        clear_matching_overrides: bool,
    ) -> (BTreeMap<String, ModelPrice>, BTreeMap<String, ModelPrice>) {
        if clear_matching_overrides {
            let mut ov = self.overrides.write();
            for k in entries.keys() {
                ov.remove(k);
            }
        }
        let mut sy = self.synced.write();
        for (k, v) in entries {
            sy.insert(k, v);
        }
        let sy_snap = sy.clone();
        drop(sy);
        *self.meta.write() = meta;
        (sy_snap, self.overrides.read().clone())
    }

    pub fn preview_diff(
        &self,
        incoming: &BTreeMap<String, ModelPrice>,
        source_used: String,
    ) -> PricingDiffPreview {
        let effective = self.effective_table();
        let overrides = self.overrides.read();
        let mut added_count = 0usize;
        let mut updated_count = 0usize;
        let mut unchanged_count = 0usize;
        let mut items = Vec::new();

        for (id, next_price) in incoming {
            match effective.get(id) {
                None => {
                    added_count += 1;
                    items.push(PricingDiffItem {
                        model_id: id.clone(),
                        status: "added".to_owned(),
                        has_override: false,
                        before: None,
                        after: next_price.clone(),
                    });
                }
                Some(cur) if same_price(cur, next_price) => {
                    unchanged_count += 1;
                }
                Some(cur) => {
                    updated_count += 1;
                    items.push(PricingDiffItem {
                        model_id: id.clone(),
                        status: "updated".to_owned(),
                        has_override: overrides.contains_key(id),
                        before: Some(cur.clone()),
                        after: next_price.clone(),
                    });
                }
            }
        }

        // Show updates first (most important), then additions, sorted alphabetically.
        items.sort_by(|a, b| {
            (a.status != "updated")
                .cmp(&(b.status != "updated"))
                .then_with(|| a.model_id.cmp(&b.model_id))
        });

        PricingDiffPreview {
            source_used,
            added_count,
            updated_count,
            unchanged_count,
            items,
        }
    }

    pub fn synced(&self) -> BTreeMap<String, ModelPrice> {
        self.synced.read().clone()
    }

    pub fn sync_meta(&self) -> PricingSyncMeta {
        self.meta.read().clone()
    }

    pub fn update_from_description(&self, model_id: &str, desc: &str) {
        if let Some(price) = parse_price_from_description(desc) {
            self.discovered.write().insert(model_id.to_owned(), price);
        }
    }

    pub fn set_overrides(&self, next: BTreeMap<String, ModelPrice>) {
        *self.overrides.write() = next;
    }

    pub fn overrides(&self) -> BTreeMap<String, ModelPrice> {
        self.overrides.read().clone()
    }

    pub fn effective_table(&self) -> BTreeMap<String, ModelPrice> {
        let mut out = default_pricing_table();
        for (k, v) in self.discovered.read().iter() {
            out.entry(k.clone()).or_insert_with(|| v.clone());
        }
        for (k, v) in self.synced.read().iter() {
            out.insert(k.clone(), v.clone());
        }
        for (k, v) in self.overrides.read().iter() {
            out.insert(k.clone(), v.clone());
        }
        out
    }

    pub fn price_for(&self, model: &str) -> ModelPrice {
        let key = model.trim().to_lowercase();
        if let Some(p) = self.overrides.read().get(&key) {
            return p.clone();
        }
        if let Some(p) = self.synced.read().get(&key) {
            return p.clone();
        }
        let defaults = default_pricing_table();
        if let Some(p) = defaults.get(&key) {
            return p.clone();
        }
        if let Some(p) = self.discovered.read().get(&key) {
            return p.clone();
        }
        if let Some(stripped) = key.split('[').next() {
            let s = stripped.trim();
            if s != key {
                return self.price_for(s);
            }
        }
        // Strip trailing YYYYMMDD date suffix (e.g. claude-opus-4-6-20260205 -> claude-opus-4-6).
        if let Some((base, tail)) = key.rsplit_once('-')
            && tail.len() == 8
            && tail.chars().all(|c| c.is_ascii_digit())
            && let Some(p) = defaults.get(base)
        {
            return p.clone();
        }
        if key.contains("fable") || key.contains("mythos") {
            return ModelPrice::exact(8.0, 40.0, 0.2, 10.0, 16.0);
        }
        if key.contains("opus") {
            return ModelPrice::exact(4.0, 20.0, 0.2, 5.0, 8.0);
        }
        if key.contains("haiku") {
            return defaults
                .get("claude-haiku-5-5")
                .cloned()
                .unwrap_or_else(|| ModelPrice::from_base(0.10, 0.50));
        }
        ModelPrice::exact(2.0, 10.0, 0.1, 2.5, 4.0)
    }

    pub fn compute_cost_usd(
        &self,
        model: &str,
        input_tokens: u64,
        output_tokens: u64,
        cache_read_tokens: u64,
        cache_create_total_tokens: u64,
        cache_create_1h_tokens: u64,
        cache_create_5m_explicit: Option<u64>,
    ) -> f64 {
        let p = self.price_for(model);
        let prompt_total = input_tokens
            .saturating_add(cache_read_tokens)
            .saturating_add(cache_create_total_tokens);

        // Select the highest long-context tier whose threshold is strictly exceeded.
        let active_tier = p
            .tiers
            .iter()
            .filter(|t| prompt_total > t.above_tokens)
            .max_by_key(|t| t.above_tokens);

        let (in_rate, out_rate, read_rate, w5_rate, w1_rate) = match active_tier {
            Some(t) => (
                t.input_per_mtok,
                t.output_per_mtok,
                t.cache_read_per_mtok,
                t.cache_create_5m_per_mtok,
                t.cache_create_1h_per_mtok,
            ),
            None => (
                p.input_per_mtok,
                p.output_per_mtok,
                p.cache_read_per_mtok,
                p.cache_create_5m_per_mtok,
                p.cache_create_1h_per_mtok,
            ),
        };

        let c1h = cache_create_1h_tokens.min(cache_create_total_tokens);
        let c5m = cache_create_5m_explicit
            .map(|v| v.min(cache_create_total_tokens.saturating_sub(c1h)))
            .unwrap_or_else(|| cache_create_total_tokens.saturating_sub(c1h));

        let cost = (input_tokens as f64 * in_rate
            + output_tokens as f64 * out_rate
            + cache_read_tokens as f64 * read_rate
            + c5m as f64 * w5_rate
            + c1h as f64 * w1_rate)
            / 1_000_000.0;
        (cost * 1_000_000.0).round() / 1_000_000.0
    }
}

/// Fetch and parse remote LiteLLM / `sub2api` pricing JSON (trying primary URL, then fallback mirrors).
pub async fn fetch_remote_litellm_pricing(
    preferred_url: Option<&str>,
    proxy_url: Option<&str>,
) -> Result<(BTreeMap<String, ModelPrice>, String), String> {
    let mut urls: Vec<String> = Vec::new();
    if let Some(u) = preferred_url.map(str::trim).filter(|s| !s.is_empty()) {
        urls.push(u.to_owned());
    } else {
        urls.push(DEFAULT_SYNC_URL.to_owned());
        for fb in FALLBACK_SYNC_URLS {
            urls.push((*fb).to_owned());
        }
    }

    let mut builder = reqwest::Client::builder().timeout(std::time::Duration::from_secs(20));
    if let Some(px) = proxy_url.map(str::trim).filter(|s| !s.is_empty()) {
        let proxy = reqwest::Proxy::all(px).map_err(|e| format!("代理地址无效: {e}"))?;
        builder = builder.proxy(proxy);
    }
    let client = builder.build().map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))?;

    let mut errors = Vec::new();
    for url in urls {
        match client.get(&url).send().await {
            Ok(resp) if resp.status().is_success() => match resp.json::<Value>().await {
                Ok(val) => {
                    let parsed = parse_litellm_pricing_json(&val);
                    if parsed.is_empty() {
                        errors.push(format!("{url}: 未解析到 claude-* 计费条目"));
                    } else {
                        return Ok((parsed, url));
                    }
                }
                Err(e) => errors.push(format!("{url}: JSON 解析失败 ({e})")),
            },
            Ok(resp) => errors.push(format!("{url}: HTTP {}", resp.status())),
            Err(e) => errors.push(format!("{url}: {e}")),
        }
    }
    Err(errors.join(" | "))
}

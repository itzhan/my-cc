//! Multi-tenant API key store with per-key rate/concurrency quotas and atomic JSON persistence.

use crate::db::PgStore;
use crate::hub::now_ms;
use dashmap::DashMap;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::Arc;
use subtle::ConstantTimeEq;
use uuid::Uuid;

pub const DEFAULT_KEY_ID: &str = "env_default";

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct TenantKeyRecord {
    pub id: String,
    pub label: String,
    pub key_preview: String,
    pub token_hash: String,
    pub pool_id: String,
    pub enabled: bool,
    pub max_rpm: usize,
    pub max_concurrency: usize,
    pub max_body_bytes: usize,
    pub risk_exempt: bool,
    pub builtin: bool,
    pub created_at_ms: u64,
    pub last_used_at_ms: Option<u64>,
    pub total_requests: u64,
    pub total_blocked: u64,
}

#[derive(Clone, Debug, Serialize)]
pub struct TenantKeyView {
    pub id: String,
    pub label: String,
    pub key_preview: String,
    pub pool_id: String,
    pub enabled: bool,
    pub max_rpm: usize,
    pub max_concurrency: usize,
    pub max_body_bytes: usize,
    pub risk_exempt: bool,
    pub builtin: bool,
    pub created_at_ms: u64,
    pub last_used_at_ms: Option<u64>,
    pub total_requests: u64,
    pub total_blocked: u64,
}

impl From<&TenantKeyRecord> for TenantKeyView {
    fn from(r: &TenantKeyRecord) -> Self {
        Self {
            id: r.id.clone(),
            label: r.label.clone(),
            key_preview: r.key_preview.clone(),
            pool_id: r.pool_id.clone(),
            enabled: r.enabled,
            max_rpm: r.max_rpm,
            max_concurrency: r.max_concurrency,
            max_body_bytes: r.max_body_bytes,
            risk_exempt: r.risk_exempt,
            builtin: r.builtin,
            created_at_ms: r.created_at_ms,
            last_used_at_ms: r.last_used_at_ms,
            total_requests: r.total_requests,
            total_blocked: r.total_blocked,
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
pub struct CreateKeyInput {
    pub label: String,
    pub pool_id: Option<String>,
    pub max_rpm: Option<usize>,
    pub max_concurrency: Option<usize>,
    pub max_body_bytes: Option<usize>,
    pub risk_exempt: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct PatchKeyInput {
    pub label: Option<String>,
    pub pool_id: Option<String>,
    pub enabled: Option<bool>,
    pub max_rpm: Option<usize>,
    pub max_concurrency: Option<usize>,
    pub max_body_bytes: Option<usize>,
    pub risk_exempt: Option<bool>,
}

#[derive(Clone)]
pub struct TenantStore {
    keys: Arc<DashMap<String, TenantKeyRecord>>,
    default_pool_id: String,
    persist_path: Option<PathBuf>,
    save_lock: Arc<Mutex<()>>,
    allow_anonymous: bool,
    db: Arc<Mutex<Option<PgStore>>>,
}

fn sha256_hex(raw: &str) -> String {
    let mut h = Sha256::new();
    h.update(raw.as_bytes());
    hex::encode(h.finalize())
}

fn mask_key(raw: &str) -> String {
    let chars: Vec<char> = raw.chars().collect();
    if chars.len() <= 12 {
        return "****".to_owned();
    }
    let head: String = chars[..8].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}...{tail}")
}

fn ct_eq(a: &str, b: &str) -> bool {
    if a.len() != b.len() || a.is_empty() {
        return false;
    }
    a.as_bytes().ct_eq(b.as_bytes()).into()
}

impl TenantStore {
    pub fn new(
        env_api_key: &str,
        default_pool_id: String,
        persist_path: Option<PathBuf>,
        initial_keys: Vec<TenantKeyRecord>,
    ) -> Self {
        let map = DashMap::new();
        for rec in initial_keys {
            map.insert(rec.id.clone(), rec);
        }

        let trimmed = env_api_key.trim();
        let allow_anonymous = trimmed.is_empty() && map.is_empty();
        if !trimmed.is_empty() {
            let hash = sha256_hex(trimmed);
            map.entry(DEFAULT_KEY_ID.to_owned())
                .and_modify(|r| {
                    r.token_hash = hash.clone();
                    r.key_preview = mask_key(trimmed);
                    r.builtin = true;
                })
                .or_insert_with(|| TenantKeyRecord {
                    id: DEFAULT_KEY_ID.to_owned(),
                    label: "默认主密钥（.env）".to_owned(),
                    key_preview: mask_key(trimmed),
                    token_hash: hash,
                    pool_id: default_pool_id.clone(),
                    enabled: true,
                    max_rpm: 120,
                    max_concurrency: 16,
                    max_body_bytes: 8 * 1024 * 1024,
                    risk_exempt: false,
                    builtin: true,
                    created_at_ms: now_ms(),
                    last_used_at_ms: None,
                    total_requests: 0,
                    total_blocked: 0,
                });
        }

        Self {
            keys: Arc::new(map),
            default_pool_id,
            persist_path,
            save_lock: Arc::new(Mutex::new(())),
            allow_anonymous,
            db: Arc::new(Mutex::new(None)),
        }
    }

    pub fn set_db(&self, db: PgStore) {
        *self.db.lock() = Some(db);
    }

    pub fn get_record(&self, id: &str) -> Option<TenantKeyRecord> {
        self.keys.get(id).map(|r| r.value().clone())
    }

    pub fn snapshot_records(&self) -> Vec<TenantKeyRecord> {
        let mut out: Vec<TenantKeyRecord> = self.keys.iter().map(|e| e.value().clone()).collect();
        out.sort_by(|a, b| b.builtin.cmp(&a.builtin).then_with(|| a.created_at_ms.cmp(&b.created_at_ms)));
        out
    }

    pub fn list(&self) -> Vec<TenantKeyView> {
        self.snapshot_records()
            .iter()
            .map(TenantKeyView::from)
            .collect()
    }

    pub fn authenticate(&self, provided_raw: Option<&str>) -> Option<TenantKeyRecord> {
        let provided = provided_raw.map(str::trim).filter(|s| !s.is_empty());
        let Some(raw) = provided else {
            if self.allow_anonymous {
                return Some(TenantKeyRecord {
                    id: "anonymous".to_owned(),
                    label: "Anonymous".to_owned(),
                    key_preview: "-".to_owned(),
                    token_hash: String::new(),
                    pool_id: self.default_pool_id.clone(),
                    enabled: true,
                    max_rpm: 60,
                    max_concurrency: 4,
                    max_body_bytes: 8 * 1024 * 1024,
                    risk_exempt: false,
                    builtin: true,
                    created_at_ms: 0,
                    last_used_at_ms: None,
                    total_requests: 0,
                    total_blocked: 0,
                });
            }
            return None;
        };

        let digest = sha256_hex(raw);
        let mut matched_id: Option<String> = None;
        for entry in self.keys.iter() {
            if ct_eq(&entry.value().token_hash, &digest) {
                matched_id = Some(entry.key().clone());
            }
        }
        let id = matched_id?;
        let mut rec = self.keys.get_mut(&id)?;
        if !rec.enabled {
            return None;
        }
        rec.last_used_at_ms = Some(now_ms());
        rec.total_requests += 1;
        let out = rec.clone();
        drop(rec);
        if let Some(ref db) = *self.db.lock() {
            db.enqueue_key_stats(
                out.id.clone(),
                out.last_used_at_ms,
                out.total_requests,
                out.total_blocked,
            );
        }
        Some(out)
    }

    pub fn record_blocked(&self, key_id: &str) {
        if let Some(mut rec) = self.keys.get_mut(key_id) {
            rec.total_blocked += 1;
            let (id, last, reqs, blks) = (
                rec.id.clone(),
                rec.last_used_at_ms,
                rec.total_requests,
                rec.total_blocked,
            );
            drop(rec);
            if let Some(ref db) = *self.db.lock() {
                db.enqueue_key_stats(id, last, reqs, blks);
            }
        }
    }

    pub fn create(&self, input: CreateKeyInput) -> (TenantKeyView, String) {
        let label = input.label.trim();
        let label = if label.is_empty() { "未命名客户" } else { label };
        let id = format!("key_{}", &Uuid::new_v4().simple().to_string()[..12]);
        let secret = format!("sk-mc-{}{}", &Uuid::new_v4().simple().to_string(), &Uuid::new_v4().simple().to_string()[..8]);
        let rec = TenantKeyRecord {
            id: id.clone(),
            label: label.to_owned(),
            key_preview: mask_key(&secret),
            token_hash: sha256_hex(&secret),
            pool_id: input
                .pool_id
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| self.default_pool_id.clone()),
            enabled: true,
            max_rpm: input.max_rpm.unwrap_or(60).clamp(1, 10_000),
            max_concurrency: input.max_concurrency.unwrap_or(4).clamp(1, 500),
            max_body_bytes: input
                .max_body_bytes
                .unwrap_or(8 * 1024 * 1024)
                .clamp(64 * 1024, 32 * 1024 * 1024),
            risk_exempt: input.risk_exempt.unwrap_or(false),
            builtin: false,
            created_at_ms: now_ms(),
            last_used_at_ms: None,
            total_requests: 0,
            total_blocked: 0,
        };
        let view = TenantKeyView::from(&rec);
        self.keys.insert(id, rec);
        (view, secret)
    }

    pub fn patch(&self, id: &str, patch: PatchKeyInput) -> Option<TenantKeyView> {
        let mut rec = self.keys.get_mut(id)?;
        if let Some(l) = patch.label.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()) {
            rec.label = l;
        }
        if let Some(p) = patch.pool_id.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()) {
            rec.pool_id = p;
        }
        if let Some(en) = patch.enabled {
            rec.enabled = en;
        }
        if let Some(rpm) = patch.max_rpm {
            rec.max_rpm = rpm.clamp(1, 10_000);
        }
        if let Some(conc) = patch.max_concurrency {
            rec.max_concurrency = conc.clamp(1, 500);
        }
        if let Some(mb) = patch.max_body_bytes {
            rec.max_body_bytes = mb.clamp(64 * 1024, 32 * 1024 * 1024);
        }
        if let Some(ex) = patch.risk_exempt {
            rec.risk_exempt = ex;
        }
        Some(TenantKeyView::from(&*rec))
    }

    pub fn delete(&self, id: &str) -> Result<bool, &'static str> {
        if let Some(rec) = self.keys.get(id)
            && rec.builtin
        {
            return Err("内置主密钥不可删除，可改为停用");
        }
        Ok(self.keys.remove(id).is_some())
    }

    pub fn _persist_lock(&self) -> parking_lot::MutexGuard<'_, ()> {
        self.save_lock.lock()
    }

    pub fn persist_path(&self) -> Option<&PathBuf> {
        self.persist_path.as_ref()
    }
}

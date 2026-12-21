//! Bounded idle & pre-warmed ACP connection pool keyed by launch fingerprint.
//!
//! Keeps recently used non-private, MCP-path agent connections warm for a short TTL
//! so subsequent sessions in the same folder skip cold start and `initialize`.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::Value;
use sha2::{Digest, Sha256};

use super::connection::AcpConnection;
use super::manager::AcpLaunch;
use super::protocol::AcpVersion;

/// Maximum number of warm-idle connections kept after their last session detaches.
pub const MAX_IDLE_CONNECTIONS: usize = 3;
/// Maximum number of draft pre-warmed (`initialize`-only) connections kept at once.
pub const MAX_PREWARM_CONNECTIONS: usize = 1;
/// How long an idle warm connection stays parked before being evicted and killed.
pub const IDLE_TTL: Duration = Duration::from_secs(300);
/// How long a draft pre-warmed (`initialize`-only) connection stays parked before eviction.
pub const PREWARM_TTL: Duration = Duration::from_secs(90);

/// Distinguishes sessions with different tool scopes so a no-tools session never shares
/// a process with a coordinator session that has Zorvo MCP tools.
pub const TOOLS_SCOPE_NONE: u8 = 0;
pub const TOOLS_SCOPE_MCP: u8 = 1;
pub const TOOLS_SCOPE_AGENT_TOOLS: u8 = 2;

/// Launch fingerprint for pooling and sharing ACP connections.
///
/// Any change to working directory, executable, arguments, environment variables,
/// tool scope, protocol or agent version produces a distinct key and spawns a
/// fresh process.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PoolKey {
    pub cwd: PathBuf,
    pub program: String,
    pub args: Vec<String>,
    pub env_hash: [u8; 32],
    pub tools_scope: u8,
    pub protocol: AcpVersion,
    pub protocol_cache_key: Option<(String, String)>,
}

impl PoolKey {
    /// Signing in changes the identity for every tool scope of this launch.
    /// It must leave other folders, profiles, versions and environments alone.
    pub(super) fn same_launch(&self, other: &Self) -> bool {
        self.cwd == other.cwd
            && self.program == other.program
            && self.args == other.args
            && self.env_hash == other.env_hash
            && self.protocol == other.protocol
            && self.protocol_cache_key == other.protocol_cache_key
    }

    pub fn from_launch(cwd: &str, launch: &AcpLaunch, tools_scope: u8) -> Self {
        let canonical_cwd = Path::new(cwd)
            .canonicalize()
            .unwrap_or_else(|_| PathBuf::from(cwd));
        Self {
            cwd: canonical_cwd,
            program: launch.program.clone(),
            args: launch.args.clone(),
            env_hash: hash_env(&launch.env),
            tools_scope,
            protocol: launch.protocol,
            protocol_cache_key: launch.protocol_cache_key.clone(),
        }
    }
}

/// Non-reversible length-prefixed SHA-256 hash of sorted `(key, value)` env pairs.
fn hash_env(env: &[(String, String)]) -> [u8; 32] {
    let mut pairs: Vec<(&str, &str)> = env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    pairs.sort_unstable();
    let mut hasher = Sha256::new();
    for (k, v) in pairs {
        hasher.update((k.len() as u64).to_le_bytes());
        hasher.update(k.as_bytes());
        hasher.update((v.len() as u64).to_le_bytes());
        hasher.update(v.as_bytes());
    }
    hasher.finalize().into()
}

/// Whether a parked connection already ran a real session (`WarmIdle`) or only `initialize` (`Prewarmed`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PooledKind {
    WarmIdle,
    Prewarmed,
}

impl PooledKind {
    pub fn ttl(self) -> Duration {
        match self {
            Self::WarmIdle => IDLE_TTL,
            Self::Prewarmed => PREWARM_TTL,
        }
    }
}

pub struct PooledConnection {
    pub connection: Arc<AcpConnection>,
    pub connection_key: u64,
    pub key: PoolKey,
    pub init: Value,
    pub kind: PooledKind,
    pub parked_at: Instant,
}

impl PooledConnection {
    fn is_expired(&self, now: Instant) -> bool {
        now.saturating_duration_since(self.parked_at) >= self.kind.ttl()
    }
}

/// Bounded in-memory pool of parked connections. Every method that evicts entries returns
/// the evicted `Arc<AcpConnection>` handles so callers can kill them **outside** the mutex lock.
#[derive(Default)]
pub struct IdlePool {
    entries: Vec<PooledConnection>,
}

impl IdlePool {
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// True if a non-expired entry for `key` is currently parked.
    pub fn has_key(&self, key: &PoolKey, now: Instant) -> bool {
        self.entries
            .iter()
            .any(|entry| entry.key == *key && !entry.is_expired(now))
    }

    /// Removes and returns all expired connections so the caller can kill them off-lock.
    pub fn evict_expired(&mut self, now: Instant) -> Vec<Arc<AcpConnection>> {
        let mut evicted = Vec::new();
        let mut kept = Vec::with_capacity(self.entries.len());
        for entry in self.entries.drain(..) {
            if entry.is_expired(now) {
                evicted.push(entry.connection);
            } else {
                kept.push(entry);
            }
        }
        self.entries = kept;
        evicted
    }

    /// Parks `entry` and returns any connections evicted due to expiry or capacity limits.
    pub fn park(&mut self, entry: PooledConnection, now: Instant) -> Vec<Arc<AcpConnection>> {
        let mut evicted = self.evict_expired(now);
        let limit = match entry.kind {
            PooledKind::WarmIdle => MAX_IDLE_CONNECTIONS,
            PooledKind::Prewarmed => MAX_PREWARM_CONNECTIONS,
        };
        let kind = entry.kind;
        self.entries.push(entry);
        // Evict oldest entries of the same kind until within capacity.
        loop {
            let count = self.entries.iter().filter(|e| e.kind == kind).count();
            if count <= limit {
                break;
            }
            if let Some(oldest_idx) = self
                .entries
                .iter()
                .enumerate()
                .filter(|(_, e)| e.kind == kind)
                .min_by_key(|(_, e)| e.parked_at)
                .map(|(idx, _)| idx)
            {
                let removed = self.entries.remove(oldest_idx);
                evicted.push(removed.connection);
            } else {
                break;
            }
        }
        evicted
    }

    /// Claims a matching non-expired connection for `key`, preferring `WarmIdle` over `Prewarmed`.
    /// Returns `(claimed, expired_to_kill)`.
    pub fn claim(
        &mut self,
        key: &PoolKey,
        now: Instant,
    ) -> (Option<PooledConnection>, Vec<Arc<AcpConnection>>) {
        let evicted = self.evict_expired(now);
        let idx = self
            .entries
            .iter()
            .enumerate()
            .filter(|(_, e)| e.key == *key)
            .min_by_key(|(_, e)| match e.kind {
                PooledKind::WarmIdle => 0u8,
                PooledKind::Prewarmed => 1u8,
            })
            .map(|(i, _)| i);
        let claimed = idx.map(|i| self.entries.remove(i));
        (claimed, evicted)
    }

    /// Removes any parked entry with `connection_key` (e.g. after `ConnectionEvent::Exited`).
    pub fn remove_by_key(&mut self, connection_key: u64) {
        self.entries.retain(|e| e.connection_key != connection_key);
    }

    /// Removes and returns all parked connections running under `dir` (by program or PATH).
    pub fn evict_under(&mut self, dir: &Path) -> Vec<Arc<AcpConnection>> {
        let mut evicted = Vec::new();
        let mut kept = Vec::with_capacity(self.entries.len());
        for entry in self.entries.drain(..) {
            let matches = Path::new(entry.connection.program()).starts_with(dir)
                || entry
                    .connection
                    .path_entries()
                    .iter()
                    .any(|p| Path::new(p).starts_with(dir));
            if matches {
                evicted.push(entry.connection);
            } else {
                kept.push(entry);
            }
        }
        self.entries = kept;
        evicted
    }

    /// Drop stale idle identities across tool scopes after a successful login.
    pub(super) fn evict_launch(&mut self, key: &PoolKey) -> Vec<Arc<AcpConnection>> {
        self.entries
            .extract_if(.., |entry| entry.key.same_launch(key))
            .map(|entry| entry.connection)
            .collect()
    }

    /// Removes and returns all parked connections matching `program` (e.g. after sign-in/setup).
    pub fn evict_program(&mut self, program: &str) -> Vec<Arc<AcpConnection>> {
        let mut evicted = Vec::new();
        let mut kept = Vec::with_capacity(self.entries.len());
        for entry in self.entries.drain(..) {
            if entry.key.program == program {
                evicted.push(entry.connection);
            } else {
                kept.push(entry);
            }
        }
        self.entries = kept;
        evicted
    }

    /// Drains and returns every parked connection (used by `stop_all` and `Drop`).
    pub fn drain_all(&mut self) -> Vec<Arc<AcpConnection>> {
        self.entries.drain(..).map(|e| e.connection).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::protocol::AcpVersion;

    fn sample_launch(program: &str, env: Vec<(&str, &str)>) -> AcpLaunch {
        AcpLaunch {
            program: program.to_string(),
            args: vec!["acp".to_string()],
            env: env
                .into_iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
            private: false,
            mcp_servers: Vec::new(),
            workflows: None,
            protocol: AcpVersion::V1,
            protocol_cache_key: None,
        }
    }

    #[test]
    fn pool_key_is_order_independent_for_env_and_sensitive_to_changes() {
        let a = PoolKey::from_launch(
            "/tmp",
            &sample_launch("opencode", vec![("A", "1"), ("B", "2")]),
            TOOLS_SCOPE_MCP,
        );
        let b = PoolKey::from_launch(
            "/tmp",
            &sample_launch("opencode", vec![("B", "2"), ("A", "1")]),
            TOOLS_SCOPE_MCP,
        );
        assert_eq!(a, b);

        let diff_env = PoolKey::from_launch(
            "/tmp",
            &sample_launch("opencode", vec![("A", "1"), ("B", "3")]),
            TOOLS_SCOPE_MCP,
        );
        assert_ne!(a, diff_env);

        let diff_scope = PoolKey::from_launch(
            "/tmp",
            &sample_launch("opencode", vec![("A", "1"), ("B", "2")]),
            TOOLS_SCOPE_NONE,
        );
        assert_ne!(a, diff_scope);

        let diff_prog = PoolKey::from_launch(
            "/tmp",
            &sample_launch("qwen", vec![("A", "1"), ("B", "2")]),
            TOOLS_SCOPE_MCP,
        );
        assert_ne!(a, diff_prog);

        let mut v2 = sample_launch("opencode", vec![("A", "1"), ("B", "2")]);
        v2.protocol = AcpVersion::V2;
        let diff_protocol = PoolKey::from_launch("/tmp", &v2, TOOLS_SCOPE_MCP);
        assert_ne!(a, diff_protocol);
    }

    #[test]
    fn pool_key_distinguishes_agent_versions() {
        let old = sample_launch("opencode", vec![("A", "1")]);
        let mut next = old.clone();
        next.protocol_cache_key = Some(("opencode".to_string(), "2.0.0".to_string()));
        let mut old_keyed = old.clone();
        old_keyed.protocol_cache_key = Some(("opencode".to_string(), "1.0.0".to_string()));

        let a = PoolKey::from_launch("/tmp", &old_keyed, TOOLS_SCOPE_MCP);
        let b = PoolKey::from_launch("/tmp", &next, TOOLS_SCOPE_MCP);
        assert_ne!(a, b);
        assert_ne!(
            a,
            PoolKey::from_launch("/tmp", &old, TOOLS_SCOPE_MCP),
            "a keyed launch must not share a pooled connection with an unkeyed one"
        );
    }

    #[test]
    fn hash_env_uses_length_prefixed_framing_to_prevent_concat_collisions() {
        let a = hash_env(&[("AB".to_string(), "C".to_string())]);
        let b = hash_env(&[("A".to_string(), "BC".to_string())]);
        assert_ne!(a, b);
    }
}

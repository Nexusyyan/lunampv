use std::path::PathBuf;
use std::sync::Mutex;

use serde_json::{Map, Value};

use crate::error::{PluginError, PluginResult};
use crate::manifest::validate_plugin_id;
use crate::registry::atomic_write_bytes;

/// Per-plugin scoped JSON key-value store backed by atomic writes under `<data_dir>/plugin-storage/`.
pub struct PluginStorage {
    storage_dir: PathBuf,
    lock: Mutex<()>,
}

impl PluginStorage {
    pub fn new(data_dir: PathBuf) -> PluginResult<Self> {
        let storage_dir = data_dir.join("plugin-storage");
        std::fs::create_dir_all(&storage_dir)?;
        Ok(Self {
            storage_dir,
            lock: Mutex::new(()),
        })
    }

    /// Reads a single key from a plugin's JSON store.
    pub fn get(&self, plugin_id: &str, key: &str) -> PluginResult<Option<Value>> {
        validate_plugin_id(plugin_id)?;
        let _guard = self
            .lock
            .lock()
            .map_err(|_| PluginError::Io(std::io::Error::other("storage lock poisoned")))?;
        let map = self.read_map_unlocked(plugin_id)?;
        Ok(map.get(key).cloned())
    }

    /// Sets a single key in a plugin's JSON store using atomic file replacement.
    pub fn set(&self, plugin_id: &str, key: &str, value: Value) -> PluginResult<()> {
        validate_plugin_id(plugin_id)?;
        if key.is_empty() || key.len() > 256 {
            return Err(PluginError::InvalidManifest(
                "storage key length must be 1..=256".into(),
            ));
        }
        let _guard = self
            .lock
            .lock()
            .map_err(|_| PluginError::Io(std::io::Error::other("storage lock poisoned")))?;
        let mut map = self.read_map_unlocked(plugin_id)?;
        map.insert(key.to_string(), value);
        self.write_map_unlocked(plugin_id, &map)
    }

    /// Deletes a key from a plugin's JSON store.
    pub fn delete(&self, plugin_id: &str, key: &str) -> PluginResult<bool> {
        validate_plugin_id(plugin_id)?;
        let _guard = self
            .lock
            .lock()
            .map_err(|_| PluginError::Io(std::io::Error::other("storage lock poisoned")))?;
        let mut map = self.read_map_unlocked(plugin_id)?;
        let removed = map.remove(key).is_some();
        if removed {
            self.write_map_unlocked(plugin_id, &map)?;
        }
        Ok(removed)
    }

    /// Reads the full JSON object for a plugin.
    pub fn get_all(&self, plugin_id: &str) -> PluginResult<Map<String, Value>> {
        validate_plugin_id(plugin_id)?;
        let _guard = self
            .lock
            .lock()
            .map_err(|_| PluginError::Io(std::io::Error::other("storage lock poisoned")))?;
        self.read_map_unlocked(plugin_id)
    }

    fn plugin_file_path(&self, plugin_id: &str) -> PathBuf {
        self.storage_dir.join(format!("{plugin_id}.json"))
    }

    fn read_map_unlocked(&self, plugin_id: &str) -> PluginResult<Map<String, Value>> {
        let path = self.plugin_file_path(plugin_id);
        if !path.is_file() {
            return Ok(Map::new());
        }
        let raw = std::fs::read_to_string(&path)?;
        let val: Value = serde_json::from_str(&raw)?;
        match val {
            Value::Object(map) => Ok(map),
            _ => Ok(Map::new()),
        }
    }

    fn write_map_unlocked(&self, plugin_id: &str, map: &Map<String, Value>) -> PluginResult<()> {
        let path = self.plugin_file_path(plugin_id);
        let bytes = serde_json::to_vec_pretty(&Value::Object(map.clone()))?;
        atomic_write_bytes(&path, &bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn scoped_storage_roundtrip_and_isolation() {
        let tmp = TempDir::new().expect("tempdir");
        let storage = PluginStorage::new(tmp.path().to_path_buf()).expect("init");

        storage
            .set("watch-together", "relay_url", serde_json::json!("ws://127.0.0.1:8787/ws"))
            .expect("set");
        storage
            .set("quality-lab", "preset", serde_json::json!("anime4k-balanced"))
            .expect("set");

        assert_eq!(
            storage.get("watch-together", "relay_url").expect("get"),
            Some(serde_json::json!("ws://127.0.0.1:8787/ws"))
        );
        assert_eq!(storage.get("watch-together", "preset").expect("get"), None);
        assert!(storage.delete("watch-together", "relay_url").expect("del"));
        assert_eq!(storage.get("watch-together", "relay_url").expect("get"), None);

        assert!(storage.set("../escape", "k", serde_json::json!(1)).is_err());
    }
}

//! Optional SQLite storage. Each device update and its receipts commit together.
use std::{collections::HashMap, path::Path, sync::Arc};

use anyhow::{ensure, Result};
use parking_lot::Mutex;
use rusqlite::{params, Connection, TransactionBehavior};

pub(crate) mod pa;

use crate::tenant::{CommandReceipt, Device, Tenant};

pub(crate) struct StateDb(Mutex<Connection>);
pub(crate) type Tenants = HashMap<String, Arc<Mutex<Tenant>>>;

impl StateDb {
    pub(crate) fn open(path: &Path) -> Result<(Self, Tenants)> {
        #[cfg(unix)]
        if path != Path::new(":memory:") {
            use std::os::unix::fs::OpenOptionsExt;
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(path)
            {
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error.into()),
            }
        }
        let mut db = Connection::open(path)?;
        db.execute_batch(
            "PRAGMA foreign_keys = ON;
             CREATE TABLE IF NOT EXISTS devices (
                user_id TEXT NOT NULL, device_id TEXT NOT NULL, name TEXT NOT NULL,
                messaging_node_id TEXT, canonical_node_id TEXT, aliases_json TEXT NOT NULL,
                capabilities_json TEXT NOT NULL, os_arch TEXT, repos_json TEXT NOT NULL,
                fencing_epoch INTEGER NOT NULL, last_seen_ms INTEGER NOT NULL,
                PRIMARY KEY (user_id, device_id)
             );",
        )?;
        for table in ["pending_commands", "delivery_receipts"] {
            db.execute_batch(&format!(
                "CREATE TABLE IF NOT EXISTS {table} (
                    user_id TEXT NOT NULL, device_id TEXT NOT NULL, request_id TEXT NOT NULL,
                    idempotency_key TEXT, fencing_epoch INTEGER NOT NULL, status TEXT NOT NULL,
                    expires_at INTEGER NOT NULL, receipt_json TEXT NOT NULL,
                    PRIMARY KEY (user_id, device_id, request_id),
                    FOREIGN KEY (user_id, device_id) REFERENCES devices ON DELETE CASCADE
                 );"
            ))?;
        }
        pa::initialize(&db)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute("UPDATE devices SET fencing_epoch = fencing_epoch + 1", [])?;
        let mut tenants = Tenants::new();
        {
            let mut devices = tx.prepare(
                "SELECT user_id, device_id, name, messaging_node_id, canonical_node_id,
                        aliases_json, capabilities_json, os_arch, repos_json, fencing_epoch, last_seen_ms
                 FROM devices",
            )?;
            let mut rows = devices.query([])?;
            let mut receipts = tx.prepare(
                "SELECT request_id, idempotency_key, receipt_json FROM pending_commands
                 WHERE user_id = ?1 AND device_id = ?2
                 UNION ALL
                 SELECT request_id, idempotency_key, receipt_json FROM delivery_receipts
                 WHERE user_id = ?1 AND device_id = ?2",
            )?;
            while let Some(row) = rows.next()? {
                let user: String = row.get(0)?;
                let id: String = row.get(1)?;
                let mut device = Device::new(row.get(2)?, row.get(10)?);
                device.messaging_node_id = row.get(3)?;
                device.profile.canonical_node_id = row.get(4)?;
                device.profile.node_aliases = serde_json::from_str(row.get_ref(5)?.as_str()?)?;
                device.capabilities = serde_json::from_str(row.get_ref(6)?.as_str()?)?;
                device.profile.os_arch = row.get(7)?;
                device.profile.repos = serde_json::from_str(row.get_ref(8)?.as_str()?)?;
                device.fencing_epoch = row.get(9)?;
                let mut command_rows = receipts.query(params![user, id])?;
                while let Some(command) = command_rows.next()? {
                    let request_id: String = command.get(0)?;
                    let receipt: CommandReceipt =
                        serde_json::from_str(command.get_ref(2)?.as_str()?)?;
                    if let Some(key) = command.get::<_, Option<String>>(1)? {
                        device.command_keys.insert(key, request_id.clone());
                    }
                    device.sessions.restore_command_target(&receipt);
                    device.commands.insert(request_id, receipt);
                }
                tenants
                    .entry(user)
                    .or_default()
                    .lock()
                    .devices
                    .insert(id, device);
            }
        }
        tx.commit()?;
        Ok((Self(Mutex::new(db)), tenants))
    }

    pub(crate) fn save(
        &self,
        user: &str,
        id: &str,
        device: &Device,
        expected_epoch: u64,
    ) -> Result<()> {
        let mut db = self.0.lock();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = tx.execute(
            "INSERT INTO devices VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)
             ON CONFLICT(user_id, device_id) DO UPDATE SET
                name=excluded.name, messaging_node_id=excluded.messaging_node_id,
                canonical_node_id=excluded.canonical_node_id, aliases_json=excluded.aliases_json,
                capabilities_json=excluded.capabilities_json, os_arch=excluded.os_arch,
                repos_json=excluded.repos_json, fencing_epoch=excluded.fencing_epoch,
                last_seen_ms=excluded.last_seen_ms WHERE devices.fencing_epoch = ?12",
            params![
                user,
                id,
                device.name,
                device.messaging_node_id,
                device.profile.canonical_node_id,
                serde_json::to_string(&device.profile.node_aliases)?,
                serde_json::to_string(&device.capabilities)?,
                device.profile.os_arch,
                serde_json::to_string(&device.profile.repos)?,
                device.fencing_epoch,
                device.last_seen_ms,
                expected_epoch
            ],
        )?;
        ensure!(changed == 1, "stale relay device epoch");
        for table in ["pending_commands", "delivery_receipts"] {
            tx.execute(
                &format!("DELETE FROM {table} WHERE user_id=?1 AND device_id=?2"),
                params![user, id],
            )?;
        }
        let keys: HashMap<_, _> = device
            .command_keys
            .iter()
            .map(|(key, request)| (request, key))
            .collect();
        for (request, receipt) in &device.commands {
            let table = if receipt.is_pending() {
                "pending_commands"
            } else {
                "delivery_receipts"
            };
            tx.execute(
                &format!("INSERT INTO {table} VALUES (?1,?2,?3,?4,?5,?6,?7,?8)"),
                params![
                    user,
                    id,
                    request,
                    keys.get(request).copied(),
                    device.fencing_epoch,
                    receipt.status,
                    receipt.expires_at,
                    serde_json::to_string(receipt)?
                ],
            )?;
        }
        tx.commit()?;
        Ok(())
    }
}

//! Opaque device-to-device forwarding for `peer.link.v1`.
//!
//! The center is deliberately a dumb pipe: it checks that both ends are in the
//! same tenant (they can only be reached through one `Tenant`, which is keyed by
//! the verified token `sub`), that the receiver is online and has declared the
//! same capability, and that the frame fits the size and rate budget. The
//! `data` payload is never parsed, logged, or stored.

use kode_relay_protocol::{ServerFrame, MAX_PEER_FRAME_BYTES};
use serde_json::Value;

use crate::tenant::Tenant;

/// Longest accepted `channel` label. Channels are chosen by the sending link
/// and only echoed back, so a short opaque token is enough.
const MAX_CHANNEL_CHARS: usize = 64;

/// Why a frame was dropped. All reasons are reported only to the sender.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Reject {
    Unsupported,
    TooLarge,
    InvalidChannel,
    RateLimited,
    Offline,
    UnknownPeer,
}

fn opaque_len(data: &Value) -> usize {
    // Serialized length is what actually crosses the socket, and it is what an
    // attacker controls; `Value` depth is bounded by the JSON parser.
    serde_json::to_string(data).map_or(usize::MAX, |raw| raw.len())
}

/// Forwards one opaque frame to another device of the same tenant.
pub(crate) fn forward(
    tenant: &mut Tenant,
    from: &str,
    to_device: &str,
    channel: &str,
    seq: u64,
    data: Value,
    now: u64,
) -> Result<(), (Reject, String)> {
    if channel.is_empty()
        || channel.len() > MAX_CHANNEL_CHARS
        || !channel
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b':'))
    {
        return Err((Reject::InvalidChannel, "invalid peer channel".into()));
    }
    if to_device == from {
        return Err((Reject::UnknownPeer, "peer frame addressed to self".into()));
    }
    let bytes = opaque_len(&data);
    if bytes > MAX_PEER_FRAME_BYTES {
        return Err((Reject::TooLarge, "peer frame too large".into()));
    }
    // Charge the sender before any other check so a flood of invalid addresses
    // still consumes quota.
    let Some(sender) = tenant.devices.get_mut(from) else {
        return Err((Reject::UnknownPeer, "unknown sender".into()));
    };
    let allowed = sender.peer_rate.allow(now, bytes);
    if !allowed {
        return Err((Reject::RateLimited, "peer frame rate exceeded".into()));
    }
    if !sender.peer_link {
        return Err((
            Reject::Unsupported,
            "peer.link.v1 was not negotiated by the sender".into(),
        ));
    }
    let Some(target) = tenant.devices.get(to_device) else {
        return Err((Reject::UnknownPeer, "unknown peer device".into()));
    };
    if !target.peer_link {
        return Err((
            Reject::Unsupported,
            "peer.link.v1 was not declared by the target".into(),
        ));
    }
    let Some(agent) = &target.agent else {
        return Err((Reject::Offline, "peer device is offline".into()));
    };
    if agent
        .tx
        .send(ServerFrame::PeerFrame {
            from_device: from.into(),
            channel: channel.into(),
            seq,
            data,
        })
        .is_err()
    {
        return Err((Reject::Offline, "peer device is gone".into()));
    }
    Ok(())
}

/// Tells capable devices that `device` came online (`online = true`) or left.
pub(crate) fn announce(tenant: &Tenant, device: &str, online: bool) {
    let Some(peer) = tenant.devices.get(device) else {
        return;
    };
    if !peer.peer_link && online {
        return;
    }
    let frame = ServerFrame::PeerState {
        device: device.into(),
        online: online && peer.peer_link,
        messaging_node_id: peer.messaging_node_id.clone(),
    };
    for (id, other) in &tenant.devices {
        if id == device || !other.peer_link {
            continue;
        }
        if let Some(agent) = &other.agent {
            let _ = agent.tx.send(frame.clone());
        }
    }
}

/// Every currently online `peer.link.v1` device, sent to a device right after
/// it declares the capability so it does not have to wait for a reconnect.
pub(crate) fn roster(tenant: &Tenant, device: &str) -> Vec<ServerFrame> {
    tenant
        .devices
        .iter()
        .filter(|(id, d)| id.as_str() != device && d.peer_link && d.agent.is_some())
        .map(|(id, d)| ServerFrame::PeerState {
            device: id.clone(),
            online: true,
            messaging_node_id: d.messaging_node_id.clone(),
        })
        .collect()
}

/// Reply sent back to the sender when a frame cannot be delivered.
pub(crate) fn unsupported(to_device: &str, channel: &str, seq: u64) -> ServerFrame {
    ServerFrame::PeerUnsupported {
        to_device: to_device.into(),
        channel: channel.into(),
        seq,
    }
}

/// Messaging node ids are opaque slugs; keep them bounded and printable so a
/// device cannot make another device see control characters or huge labels.
pub(crate) fn valid_messaging_node_id(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 128
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b':'))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tenant::{AgentConn, Device};
    use kode_relay_protocol::PEER_FRAME_RATE;
    use tokio::sync::mpsc;

    fn device(name: &str, link: bool) -> (Device, mpsc::UnboundedReceiver<ServerFrame>) {
        let mut device = Device::new(name.into(), 1);
        device.peer_link = link;
        let (tx, rx) = mpsc::unbounded_channel();
        device.agent = Some(AgentConn {
            connection_id: name.into(),
            tx,
        });
        (device, rx)
    }

    fn tenant() -> Tenant {
        let mut tenant = Tenant::default();
        let (a, _) = device("a", true);
        let (b, _) = device("b", true);
        tenant.devices.insert("a".into(), a);
        tenant.devices.insert("b".into(), b);
        tenant
    }

    #[test]
    fn forwards_opaque_data_between_two_capable_devices() {
        let mut tenant = tenant();
        let mut rx = {
            let (tx, rx) = mpsc::unbounded_channel();
            tenant.devices.get_mut("b").unwrap().agent = Some(AgentConn {
                connection_id: "b".into(),
                tx,
            });
            rx
        };
        forward(
            &mut tenant,
            "a",
            "b",
            "link",
            7,
            serde_json::json!({"x":1}),
            1000,
        )
        .unwrap();
        let frame = rx.try_recv().unwrap();
        assert!(matches!(
            frame,
            ServerFrame::PeerFrame { from_device, channel, seq, data }
                if from_device == "a" && channel == "link" && seq == 7 && data["x"] == 1
        ));
    }

    #[test]
    fn rejects_undeclared_offline_oversized_mismatched_and_flooded_frames() {
        let mut tenant = tenant();
        tenant.devices.get_mut("b").unwrap().peer_link = false;
        assert_eq!(
            forward(&mut tenant, "a", "b", "link", 1, Value::Null, 1000)
                .unwrap_err()
                .0,
            Reject::Unsupported
        );
        tenant.devices.get_mut("b").unwrap().agent = None;
        tenant.devices.get_mut("b").unwrap().peer_link = true;
        assert_eq!(
            forward(&mut tenant, "a", "b", "link", 1, Value::Null, 1000)
                .unwrap_err()
                .0,
            Reject::Offline
        );
        assert_eq!(
            forward(&mut tenant, "a", "missing", "link", 1, Value::Null, 1000)
                .unwrap_err()
                .0,
            Reject::UnknownPeer
        );
        assert_eq!(
            forward(&mut tenant, "a", "b", "", 1, Value::Null, 1000)
                .unwrap_err()
                .0,
            Reject::InvalidChannel
        );
        let big = Value::String("x".repeat(MAX_PEER_FRAME_BYTES));
        assert_eq!(
            forward(&mut tenant, "a", "b", "link", 1, big, 1000)
                .unwrap_err()
                .0,
            Reject::TooLarge
        );
        // A device that never declared the capability cannot send either.
        tenant.devices.get_mut("a").unwrap().peer_link = false;
        assert_eq!(
            forward(&mut tenant, "a", "b", "link", 1, Value::Null, 1000)
                .unwrap_err()
                .0,
            Reject::Unsupported
        );
        tenant.devices.get_mut("a").unwrap().peer_link = true;
        for _ in 0..PEER_FRAME_RATE {
            let _ = forward(&mut tenant, "a", "b", "link", 1, Value::Null, 1000);
        }
        assert_eq!(
            forward(&mut tenant, "a", "b", "link", 1, Value::Null, 1000)
                .unwrap_err()
                .0,
            Reject::RateLimited
        );
        // The next window resets the bucket.
        assert_eq!(
            forward(&mut tenant, "a", "b", "link", 1, Value::Null, 2000)
                .unwrap_err()
                .0,
            Reject::Offline
        );
    }

    #[test]
    fn announces_presence_only_to_capable_peers() {
        let mut tenant = tenant();
        let (rx_tx, mut rx) = mpsc::unbounded_channel();
        tenant.devices.get_mut("b").unwrap().agent = Some(AgentConn {
            connection_id: "b".into(),
            tx: rx_tx,
        });
        tenant.devices.get_mut("a").unwrap().messaging_node_id = Some("node-a".into());
        announce(&tenant, "a", true);
        let frame = rx.try_recv().unwrap();
        assert!(matches!(
            frame,
            ServerFrame::PeerState { device, online, messaging_node_id }
                if device == "a" && online && messaging_node_id.as_deref() == Some("node-a")
        ));
        let roster = roster(&tenant, "b");
        assert_eq!(roster.len(), 1);
        announce(&tenant, "a", false);
        assert!(matches!(
            rx.try_recv().unwrap(),
            ServerFrame::PeerState { online: false, .. }
        ));
    }

    #[test]
    fn a_frame_from_another_tenant_cannot_be_expressed() {
        // Two `Tenant`s are disjoint maps; a device in one can never name a
        // device in the other because forwarding runs inside a single `Tenant`.
        let mut a = tenant();
        let mut b = Tenant::default();
        let (dev, _) = device("solo", true);
        b.devices.insert("solo".into(), dev);
        assert_eq!(
            forward(&mut a, "a", "solo", "link", 1, Value::Null, 1000)
                .unwrap_err()
                .0,
            Reject::UnknownPeer
        );
    }
}

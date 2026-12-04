//! Listening ports shared by the desktop bridge and `kode headless`.
//!
//! Both default to `127.0.0.1:47870`, so a machine can easily run two Kode
//! frontends at once (the desktop plus a terminal `kode headless`). Every
//! bridge therefore binds through [`bind_with_fallback`]: the requested port
//! when it is free, an ephemeral port on the same address when it is not.
//! Failing to bind a fixed default must never take a whole instance down.

use std::{
    io,
    net::{Ipv4Addr, SocketAddr},
};

use tokio::net::TcpListener;

/// Binds `bind`, replacing an occupied port with an ephemeral one on the same
/// address. Returns the listener and whether the fallback was used.
///
/// An unspecified bind is checked through loopback first: `0.0.0.0:P` succeeds
/// even while another process listens on `127.0.0.1:P`, and the kernel then
/// routes every loopback connection to that other process, leaving this
/// listener silently unreachable.
pub async fn bind_with_fallback(bind: SocketAddr) -> io::Result<(TcpListener, bool)> {
    if bind.port() != 0 && !bind.ip().is_loopback() {
        let loopback = SocketAddr::new(Ipv4Addr::LOCALHOST.into(), bind.port());
        match TcpListener::bind(loopback).await {
            Ok(probe) => drop(probe),
            Err(error) if error.kind() == io::ErrorKind::AddrInUse => {
                let fallback = SocketAddr::new(bind.ip(), 0);
                return TcpListener::bind(fallback)
                    .await
                    .map(|listener| (listener, true));
            }
            Err(error) => return Err(error),
        }
    }
    match TcpListener::bind(bind).await {
        Ok(listener) => Ok((listener, false)),
        Err(error) if error.kind() == io::ErrorKind::AddrInUse && bind.port() != 0 => {
            let fallback = SocketAddr::new(bind.ip(), 0);
            TcpListener::bind(fallback)
                .await
                .map(|listener| (listener, true))
        }
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::bind_with_fallback;
    use std::net::{Ipv4Addr, SocketAddr};

    #[tokio::test]
    async fn occupied_port_falls_back_to_an_available_port() {
        let occupied = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let requested = occupied.local_addr().unwrap();

        let (listener, used_fallback) = bind_with_fallback(requested).await.unwrap();

        assert!(used_fallback);
        assert_ne!(listener.local_addr().unwrap().port(), requested.port());
    }

    #[tokio::test]
    async fn available_port_is_used_without_fallback() {
        let requested = SocketAddr::new(Ipv4Addr::LOCALHOST.into(), 0);

        let (listener, used_fallback) = bind_with_fallback(requested).await.unwrap();

        assert!(!used_fallback);
        assert_ne!(listener.local_addr().unwrap().port(), 0);
    }

    /// Loopback occupied by another process: binding `0.0.0.0:P` must not
    /// succeed silently, or the traffic is hijacked.
    #[tokio::test]
    async fn unspecified_bind_falls_back_when_loopback_is_occupied() {
        let occupied = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let port = occupied.local_addr().unwrap().port();
        let requested = SocketAddr::new(Ipv4Addr::UNSPECIFIED.into(), port);

        let (listener, used_fallback) = bind_with_fallback(requested).await.unwrap();

        assert!(used_fallback);
        assert_ne!(listener.local_addr().unwrap().port(), port);
    }
}

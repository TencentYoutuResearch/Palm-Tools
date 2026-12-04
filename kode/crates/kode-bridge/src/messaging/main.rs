//! Standalone entry for dsh users. Reuses the unified Kode workbench service.
use anyhow::Result;

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .init();
    kode_bridge::messaging::server::run(std::env::args().skip(1)).await
}

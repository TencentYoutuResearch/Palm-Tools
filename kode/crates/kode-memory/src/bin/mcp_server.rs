#[tokio::main(flavor = "current_thread")]
async fn main() -> anyhow::Result<()> {
    kode_memory::mcp_server::run().await
}

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--mcp-proxy") {
        let args = match kode_bridge::messaging::mcp_proxy::parse_stdio_cli_args(
            std::env::args().skip(2),
        ) {
            Ok(args) => args,
            Err(error) => {
                eprintln!("Kode MCP proxy: {error:#}");
                std::process::exit(2);
            }
        };
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("Kode MCP proxy runtime");
        if let Err(error) =
            runtime.block_on(kode_bridge::messaging::mcp_proxy::run_stdio_from_process(args))
        {
            eprintln!("Kode MCP proxy: {error:#}");
            std::process::exit(1);
        }
        return;
    }
    if std::env::args().nth(1).as_deref() == Some("--kode-session-mcp") {
        let runtime=tokio::runtime::Runtime::new().expect("Kode MCP runtime");
        if let Err(error)=runtime.block_on(kode_bridge::session_mcp::run()){eprintln!("Kode MCP: {error:#}");std::process::exit(1)}
        return;
    }
    if std::env::args().nth(1).as_deref() == Some("--kode-ssh-tunnel") {
        let runtime = tokio::runtime::Runtime::new().expect("Kode SSH tunnel runtime");
        if let Err(error) = runtime.block_on(kode_bridge::messaging::run_stdio_tunnel(std::env::args().skip(2))) {
            eprintln!("Kode SSH tunnel: {error:#}");
            std::process::exit(1)
        }
        return;
    }
    if std::env::args().nth(1).as_deref() == Some("--kode-workbench-server") {
        let runtime = tokio::runtime::Runtime::new().expect("Kode backend runtime");
        if let Err(error) = runtime.block_on(kode_bridge::messaging::server::run(std::env::args().skip(2))) { eprintln!("Kode backend: {error:#}"); std::process::exit(1) }
        return;
    }
    kode_gui_lib::run()
}

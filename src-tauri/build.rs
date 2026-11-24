fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        let assets = "binaries/hosts-extension.rs";
        println!("cargo:rerun-if-changed={assets}");
        let generated = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap())
            .join("hosts-extension.rs");
        std::fs::write(
            generated,
            std::fs::read_to_string(assets).unwrap_or_else(|_| "&[]".into()),
        )
        .expect("stage embedded Hosts extension");

        println!("cargo:rerun-if-changed=hosts-helper");
        cc::Build::new()
            .files([
                "hosts-helper/client.m",
                "hosts-helper/ipc.m",
                "hosts-helper/service.m",
            ])
            .flag("-fobjc-arc")
            .flag("-mmacosx-version-min=13.0")
            .compile("keyline_hosts_bridge");
        for framework in ["Foundation", "Security", "ServiceManagement"] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
    }
    tauri_build::build();
}

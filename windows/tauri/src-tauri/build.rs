fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "choose_root",
            "choose_node",
            "connect_backend",
            "native_message",
        ]),
    ))
    .expect("无法生成 Tauri 配置");
}

fn main() {
    println!("cargo:rerun-if-changed=../gpt-avatar.b64");
    let avatar = std::fs::read_to_string("../gpt-avatar.b64").unwrap_or_default();
    assert!(avatar.bytes().all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b)));
    println!("cargo:rustc-env=CLAWCHAT_GPT_AVATAR={avatar}");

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

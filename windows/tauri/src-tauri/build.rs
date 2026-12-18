fn main() {
    println!("cargo:rerun-if-changed=../gpt-avatar.b64");
    println!("cargo:rerun-if-changed=../ui/bridge.js");
    let avatar = match std::fs::read_to_string("../gpt-avatar.b64") {
        Ok(data) => {
            assert!(data.starts_with("iVBORw0KGgo") && data.len() == 5568);
            assert!(data.bytes().all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b)));
            data
        }
        Err(_) if std::env::var("PROFILE").as_deref() == Ok("debug") => String::new(),
        Err(e) => panic!("缺少 ChatGPT 头像，请先运行 ci/prepare.ps1：{e}"),
    };
    let script = include_str!("../ui/bridge.js").replace("__GPT_AVATAR_BASE64__", &avatar);
    let output = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    std::fs::write(output.join("bridge.js"), script).expect("写入窗口脚本失败");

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

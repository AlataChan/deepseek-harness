use std::env;
use std::fs;
use std::path::PathBuf;
use std::process::Command;

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let cli_src = manifest_dir.join("../../../packages/boot/installed-runtime/lib/cli.js");
    let resource_dir = manifest_dir.join("resources");
    fs::create_dir_all(&resource_dir).expect("create resource directory");
    if cli_src.is_file() {
        fs::copy(&cli_src, resource_dir.join("installed-runtime-cli.js"))
            .expect("copy installed-runtime CLI into resources");
    } else {
        println!(
            "cargo:warning=installed-runtime CLI is missing at {}; cargo test can proceed, but a packaged app needs that file",
            cli_src.display()
        );
    }
    println!("cargo:rerun-if-changed={}", cli_src.display());

    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
        let src_m = manifest_dir.join("src/macos_auth.m");
        let obj = out_dir.join("macos_auth.o");
        let lib = out_dir.join("libmacos_auth.a");
        println!("cargo:rerun-if-changed={}", src_m.display());

        let cc_status = Command::new("cc")
            .args([
                "-fobjc-arc",
                "-c",
                src_m.to_str().expect("utf8 path"),
                "-o",
                obj.to_str().expect("utf8 path"),
            ])
            .status()
            .expect("invoke macOS Objective-C compiler for LocalAuthentication bridge");
        assert!(cc_status.success(), "compiling src/macos_auth.m failed");

        let ar_status = Command::new("ar")
            .args([
                "rcs",
                lib.to_str().expect("utf8 path"),
                obj.to_str().expect("utf8 path"),
            ])
            .status()
            .expect("archive libmacos_auth.a");
        assert!(ar_status.success(), "archiving libmacos_auth.a failed");

        println!("cargo:rustc-link-search=native={}", out_dir.display());
        println!("cargo:rustc-link-lib=static=macos_auth");
        println!("cargo:rustc-link-lib=framework=LocalAuthentication");
        println!("cargo:rustc-link-lib=framework=Foundation");
    }

    tauri_build::build();
}

//! Builds fast/ with the same hardening as its CMakeLists.txt (only with the `cpp` feature).
#[cfg(not(feature = "cpp"))]
fn main() {}

#[cfg(feature = "cpp")]
fn main() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fast");
    println!("cargo:rerun-if-changed={}", root.join("src").display());
    println!("cargo:rerun-if-changed={}", root.join("include").display());
    let mut build = cc::Build::new();
    build
        .cpp(true)
        .std("c++20")
        .file(root.join("src/fastcdc.cpp"))
        .include(root.join("include"))
        .warnings(true)
        .extra_warnings(true)
        .warnings_into_errors(true)
        .opt_level(3);
    for flag in [
        "-Wpedantic",
        "-Wconversion",
        "-Wsign-conversion",
        "-Wshadow",
        "-fstack-protector-strong",
        "-fstack-clash-protection",
        "-fcf-protection",
        "-ftrivial-auto-var-init=zero",
        "-fno-strict-overflow",
        "-fno-delete-null-pointer-checks",
        "-fno-exceptions",
        "-D_FORTIFY_SOURCE=3",
    ] {
        build.flag_if_supported(flag);
    }
    build.compile("ws_fast");
}

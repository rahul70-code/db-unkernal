fn main() {
    // rust-embed needs the folder to exist even before the UI has been built.
    std::fs::create_dir_all("../../web/dist").unwrap();
    println!("cargo:rerun-if-changed=../../web/dist");
}

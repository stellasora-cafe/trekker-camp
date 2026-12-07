// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

fn main() {
    if std::env::var("TARGET").as_deref() == Ok("wasm32-unknown-unknown") {
        // The host clears dead stack frames (including copies inside dependencies) after each call.
        println!("cargo:rustc-link-arg=--stack-first");
        println!("cargo:rustc-link-arg=--export=__stack_pointer");
    }
}

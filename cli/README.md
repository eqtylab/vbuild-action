# vbuild-cli

The action's internal CLI and extension interface. The local orchestration is
adapted from the CID, statement, signer and manifest paths used by `eqty-cli`;
cryptography and protocol models remain in the underlying Integrity crates.
There is no dependency on `eqty-cli` or `integrity-core-rs`.

Supported operations are deliberately limited:

- `init`: P-256 soft-key import or the VComp-notary HTTP signer.
- `cid compute`: file hashing and Iroh directory collections, with optional
  embedding. Hidden files are included; `.cidignore` is honored.
- `integrity add-data-statement`, `add-metadata-statement`, and
  `add-computation-statement`: registration with the existing bare VC proof.
- `manifest generate`, `import`, `merge`, and `add-stored-blob`.
- `in-toto-attestation sign`: the action's SLSA DSSE signing path.
- `input add`: named embedded input descriptors and additional computation inputs.
- `output add`: named embedded evidence and additional computation outputs.
- `credential issue`: sign and register caller-supplied typed claims.
- `credential add`: verify and register an already signed credential.

```sh
cargo test --locked
cargo build --locked
VBUILD_SOFT_KEY=<hex-encoded-P256-key> cargo run --locked -- \
  --session /tmp/my-vbuild-session init --signer soft-key
cargo run --locked -- --session /tmp/my-vbuild-session cid compute ./
```

An explicit `--session` or `VBUILD_SESSION` is required. Session state is not
compatible with `~/.eqty-cli`. A session stores its signer privately, statements,
content-checked blobs, imported contexts, and one marker per extra output CID.
The action creates one session per invocation and binds its wrapper to it.

`manifest import` preserves parent statement IDs; like the previous action's
import path, it does not independently authenticate every imported statement.
Blob CIDs are checked before storage. `credential add` verifies the supplied
credential proof before wrapping it in a library-generated statement.

`scripts/build-cli.mjs` builds a stripped release binary and packages its ELF
interpreter and dynamically linked libraries into ignored `dist/cli/`. This
avoids hardcoded Nix-store paths and dependencies on the host's glibc version.
The package currently targets Linux x86_64, matching the previous AppImage.

Scanner-specific schema validation and policies, cloud platform registration,
cloud blob backends, hardware-key signers, revocation services, and verification
commands unrelated to attachment are outside this CLI's current scope.

use std::{
    fs,
    path::PathBuf,
    process::{Command, Output},
};

use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use integrity_lineage_models::models::statements::{Statement, StatementTrait, compute_cid};
use integrity_signer::{P256Signer, SignerType};
use serde_json::{Value, json};
use tempfile::TempDir;

const KEY: &str = "3f1c2e5a9b7d4c6f8a2e9d1b0c4a5f7e6d8b9a0c1e2f3a4b5c6d7e8f90123456";

struct Build {
    temp: TempDir,
    session: PathBuf,
}

impl Build {
    fn new() -> Self {
        let temp = TempDir::new().unwrap();
        let session = temp.path().join("session");
        Self { temp, session }
    }

    fn command(&self, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_vbuild-cli"))
            .arg("--session")
            .arg(&self.session)
            .args(args)
            .env("VBUILD_SOFT_KEY", KEY)
            .env_remove("HTTP_PROXY")
            .env_remove("HTTPS_PROXY")
            .env_remove("ALL_PROXY")
            .current_dir(self.temp.path())
            .output()
            .unwrap()
    }

    fn run(&self, args: &[&str]) -> String {
        let result = self.command(args);
        assert!(
            result.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&result.stderr)
        );
        String::from_utf8(result.stdout).unwrap().trim().to_owned()
    }

    fn init(&self) {
        self.run(&["init", "--signer", "soft-key"]);
    }

    fn write(&self, name: &str, bytes: &[u8]) {
        let path = self.temp.path().join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }

    fn manifest(&self) -> Value {
        self.run(&["manifest", "generate", "--file", "manifest.json"]);
        serde_json::from_slice(&fs::read(self.temp.path().join("manifest.json")).unwrap()).unwrap()
    }
}

#[tokio::test]
async fn action_workflow_preserves_cids_metadata_credentials_and_dsse() {
    let build = Build::new();
    build.init();
    build.write("input/abc.txt", b"abc");
    build.write("input/def.txt", b"def");
    let input = build.run(&["cid", "compute", "input"]);
    // Existing Iroh collection format used by eqty-cli and the viewer.
    assert_eq!(
        input,
        "bagaachraifnmn56rqtgbdxx5x2zvasw4slukuq2t7w3iefcmsqldn7axmrpq"
    );
    build.run(&["integrity", "add-data-statement", "--data-cid", &input]);
    build.write(
        "metadata.json",
        br#"{"name":"GitHub Repo","assetType":"Code"}"#,
    );
    build.run(&[
        "integrity",
        "add-metadata-statement",
        "--subject",
        &input,
        "--metadata",
        "metadata.json",
    ]);
    build.write("output/result.txt", b"result");
    let output = build.run(&["cid", "compute", "output"]);
    build.run(&["integrity", "add-data-statement", "--data-cid", &output]);
    let output_file = build.run(&["cid", "compute", "output/result.txt", "--store", "true"]);
    let computation = build.run(&[
        "integrity",
        "add-computation-statement",
        "--input",
        &input,
        "--output",
        &output,
    ]);
    let manifest = build.manifest();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(build.temp.path().join("manifest.json"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o644
        );
    }
    assert_eq!(manifest["version"], "3");
    assert!(manifest["statements"].get(&computation).is_some());
    assert_eq!(
        BASE64
            .decode(manifest["blobs"][&output_file].as_str().unwrap())
            .unwrap(),
        b"result"
    );
    // Input bodies remain unembedded; collection and metadata blobs are included.
    let input_file = build.run(&["cid", "compute", "input/abc.txt"]);
    assert!(manifest["blobs"].get(&input_file).is_none());
    assert!(manifest["blobs"].get(&input).is_some());
    let statements = manifest["statements"].as_object().unwrap();
    assert_eq!(statements.len(), 8); // four statements + their four bare VCs
    for (id, value) in statements {
        let typed: Statement = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(id, &typed.get_id());
        assert_eq!(id, &compute_cid(&typed).await.unwrap());
        if value["@type"] == "CredentialRegistration" {
            let credential = &value["credential"];
            integrity_vc::verify_vc(&credential.to_string(), None)
                .await
                .unwrap();
            assert!(
                statements.contains_key(
                    credential["credentialSubject"][0]["id"]
                        .as_str()
                        .or_else(|| credential["credentialSubject"]["id"].as_str())
                        .unwrap()
                )
            );
        }
    }
    // Explicit add-stored-blob still works after generation (SLSA/Sigstore path).
    build.run(&[
        "manifest",
        "add-stored-blob",
        &output_file,
        "manifest.json",
        "--out",
        "with-blob.json",
    ]);
    build.write(
        "predicate.json",
        br#"{"buildDefinition":{"buildType":"test"},"runDetails":{}}"#,
    );
    build.run(&[
        "in-toto-attestation",
        "sign",
        "--subject-name",
        "build_output",
        "--subject-cid",
        &output,
        "--predicate-type",
        "https://slsa.dev/provenance/v1",
        "--predicate",
        "predicate.json",
        "--out",
        "dsse.json",
    ]);
    let dsse: Value =
        serde_json::from_slice(&fs::read(build.temp.path().join("dsse.json")).unwrap()).unwrap();
    verify_dsse(&dsse);
    let payload: Value =
        serde_json::from_slice(&BASE64.decode(dsse["payload"].as_str().unwrap()).unwrap()).unwrap();
    assert_eq!(payload["subject"][0]["digest"]["cid"], output);
    assert_eq!(payload["predicateType"], "https://slsa.dev/provenance/v1");

    // Appended evidence is also a signed SLSA subject, with the same output set
    // used by the finalized computation. Verify the actual DSSE signature.
    build.write("report.json", br#"{"result":"fail"}"#);
    build.write(
        "report-meta.json",
        br#"{"name":"Scan Report","assetType":"ScanReport"}"#,
    );
    let report = build.run(&[
        "output",
        "add",
        "report.json",
        "--metadata",
        "report-meta.json",
    ]);
    build.run(&[
        "in-toto-attestation",
        "sign",
        "--subject-name",
        "build_output",
        "--subject-cid",
        &output,
        "--predicate-type",
        "https://slsa.dev/provenance/v1",
        "--predicate",
        "predicate.json",
        "--out",
        "dsse-with-report.json",
    ]);
    let dsse: Value =
        serde_json::from_slice(&fs::read(build.temp.path().join("dsse-with-report.json")).unwrap())
            .unwrap();
    verify_dsse(&dsse);
    let payload: Value =
        serde_json::from_slice(&BASE64.decode(dsse["payload"].as_str().unwrap()).unwrap()).unwrap();
    let subjects = payload["subject"].as_array().unwrap();
    assert_eq!(subjects.len(), 2);
    assert_eq!(subjects[0]["digest"]["cid"], output);
    assert_eq!(subjects[1]["digest"]["cid"], report);
    let computation = build.run(&[
        "integrity",
        "add-computation-statement",
        "--input",
        &input,
        "--output",
        &output,
    ]);
    let manifest = build.manifest();
    let computation_outputs = manifest["statements"][&computation]["output"]
        .as_array()
        .unwrap();
    for subject in subjects {
        assert!(computation_outputs.contains(&json!(format!(
            "urn:cid:{}",
            subject["digest"]["cid"].as_str().unwrap()
        ))));
    }
}

fn verify_dsse(dsse: &Value) {
    use p256::ecdsa::{Signature, SigningKey, signature::Verifier};
    let key = SigningKey::from_slice(&hex::decode(KEY).unwrap()).unwrap();
    let payload = BASE64.decode(dsse["payload"].as_str().unwrap()).unwrap();
    let media = dsse["payloadType"].as_str().unwrap();
    let message = format!(
        "DSSEv1 {} {} {} {}",
        media.len(),
        media,
        payload.len(),
        String::from_utf8(payload).unwrap()
    );
    let signature = Signature::from_der(
        &BASE64
            .decode(dsse["signatures"][0]["sig"].as_str().unwrap())
            .unwrap(),
    )
    .unwrap();
    key.verifying_key()
        .verify(message.as_bytes(), &signature)
        .unwrap();
}

#[test]
fn sessions_are_private_isolated_and_reject_bad_input() {
    let a = Build::new();
    let b = Build::new();
    a.init();
    b.init();
    a.write("data.txt", b"hello");
    let cid = a.run(&["cid", "compute", "data.txt", "--store", "true"]);
    a.run(&["integrity", "add-data-statement", "--data-cid", &cid]);
    assert!(b.manifest()["statements"].as_object().unwrap().is_empty());
    assert!(
        !a.command(&["init", "--signer", "soft-key"])
            .status
            .success()
    );
    assert!(
        !a.command(&[
            "integrity",
            "add-data-statement",
            "--data-cid",
            "../../signer.json"
        ])
        .status
        .success()
    );
    assert!(!a.command(&["cid", "compute", "missing"]).status.success());
    a.write("metadata.json", b"null");
    assert!(
        !a.command(&[
            "integrity",
            "add-metadata-statement",
            "--subject",
            &cid,
            "--metadata",
            "metadata.json"
        ])
        .status
        .success()
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(a.session.join("signer.json"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(&a.session).unwrap().permissions().mode() & 0o777,
            0o700
        );
    }
}

#[test]
fn cidignore_and_hidden_files_match_the_action_contract() {
    let build = Build::new();
    build.init();
    build.write("input/file", b"included");
    build.write("input/.hidden", b"hidden");
    build.write("input/.git/ignored", b"first");
    build.write("input/.cidignore", b".git/\n.cidignore\n");
    let initial = build.run(&["cid", "compute", "input"]);
    build.write("input/.git/ignored", b"changed");
    assert_eq!(build.run(&["cid", "compute", "input"]), initial);
    build.write("input/.hidden", b"changed");
    assert_ne!(build.run(&["cid", "compute", "input"]), initial);
}

#[test]
fn workflow_interface_is_append_only_and_existing_statements_cannot_be_replaced() {
    let build = Build::new();
    build.init();
    build.write("report.txt", b"report");
    build.write(
        "metadata.json",
        br#"{"name":"Report","assetType":"ScanReport"}"#,
    );
    let cid = build.run(&[
        "--append-only",
        "output",
        "add",
        "report.txt",
        "--metadata",
        "metadata.json",
    ]);
    let before = build.manifest();
    for args in [
        vec!["--append-only", "init", "--signer", "soft-key"],
        vec![
            "--append-only",
            "manifest",
            "generate",
            "--file",
            "manifest.json",
        ],
        vec![
            "--append-only",
            "manifest",
            "import",
            "--file",
            "manifest.json",
        ],
        vec!["--append-only", "cid", "compute", "report.txt"],
        vec![
            "--append-only",
            "--append-only=false",
            "manifest",
            "generate",
            "--file",
            "manifest.json",
        ],
        vec![
            "--append-only",
            "--session",
            "/tmp/another",
            "output",
            "add",
            "report.txt",
            "--metadata",
            "metadata.json",
        ],
    ] {
        assert!(
            !build.command(&args).status.success(),
            "{args:?} must be refused"
        );
    }
    let mut conflicting = before.clone();
    let (_, statement) = conflicting["statements"]
        .as_object_mut()
        .unwrap()
        .iter_mut()
        .find(|(_, s)| s["@type"] == "DataRegistration")
        .unwrap();
    statement["registeredBy"] = json!("did:example:replaced");
    build.write("conflict.json", &serde_json::to_vec(&conflicting).unwrap());
    assert!(
        !build
            .command(&["manifest", "import", "--file", "conflict.json"])
            .status
            .success()
    );
    let after = build.manifest();
    assert_eq!(after["statements"], before["statements"]);
    assert_eq!(after["blobs"][&cid], before["blobs"][&cid]);
}

#[test]
fn interrupted_writes_do_not_break_finalization() {
    let build = Build::new();
    build.init();
    build.write("report.txt", b"report");
    build.write(
        "metadata.json",
        br#"{"name":"Report","assetType":"ScanReport"}"#,
    );
    let report = build.run(&[
        "--append-only",
        "output",
        "add",
        "report.txt",
        "--metadata",
        "metadata.json",
    ]);
    // Records are staged outside the directories finalization enumerates.
    for directory in ["blobs", "statements", "outputs", "inputs"] {
        let entries: Vec<_> = fs::read_dir(build.session.join(directory))
            .map(|entries| entries.map(|e| e.unwrap().file_name()).collect())
            .unwrap_or_default();
        assert!(
            entries
                .iter()
                .all(|name| !name.to_string_lossy().starts_with('.')),
            "{directory} holds a temporary file: {entries:?}"
        );
    }
    // A step killed mid-write leaves partial temporary files behind, both in
    // the staging directory and (from older CLIs) beside the records.
    for directory in [".staging", "blobs", "statements", "outputs", "inputs"] {
        let path = build.session.join(directory);
        fs::create_dir_all(&path).unwrap();
        fs::write(path.join(".tmpAbC123"), b"{\"partial").unwrap();
    }
    build.write("output/result.txt", b"result");
    let output = build.run(&["cid", "compute", "output"]);
    build.run(&[
        "integrity",
        "add-computation-statement",
        "--input",
        &report,
        "--output",
        &output,
    ]);
    let manifest = build.manifest();
    assert!(manifest["blobs"].get(".tmpAbC123").is_none());
    assert!(manifest["blobs"].get(&report).is_some());
    let computation = manifest["statements"]
        .as_object()
        .unwrap()
        .values()
        .find(|s| s["@type"] == "ComputationRegistration")
        .unwrap();
    assert_eq!(
        computation["output"],
        json!([format!("urn:cid:{output}"), format!("urn:cid:{report}")])
    );
}

#[tokio::test]
async fn workflow_steps_cannot_issue_or_attach_identity_credentials() {
    let build = Build::new();
    build.init();
    build.write("subject.json", br#"{"id":"did:example:workload"}"#);
    for prefix in [vec![], vec!["--append-only"]] {
        let mut args = prefix.clone();
        args.extend([
            "credential",
            "issue",
            "--credential-type",
            "IdentityAttestation",
            "--subject",
            "subject.json",
        ]);
        let result = build.command(&args);
        assert!(!result.status.success(), "{args:?} must be refused");
        assert!(String::from_utf8_lossy(&result.stderr).contains("reserved"));
    }
    let signer = SignerType::P256(P256Signer::import(&hex::decode(KEY).unwrap()).unwrap());
    let unsigned = integrity_vc::build_unsigned_with_eqty_contexts(
        "urn:uuid:12345678-1234-1234-1234-123456789012",
        &signer.get_did_doc().id,
        json!({"id":"did:example:workload"}),
        Some("IdentityAttestation"),
        None,
        None,
        vec![],
    )
    .unwrap();
    let signed = integrity_vc::sign_vc(unsigned, signer, None).await.unwrap();
    build.write("identity.json", &serde_json::to_vec(&signed).unwrap());
    let result = build.command(&[
        "--append-only",
        "credential",
        "add",
        "--file",
        "identity.json",
    ]);
    assert!(!result.status.success());
    assert!(String::from_utf8_lossy(&result.stderr).contains("reserved"));
    assert!(
        build.manifest()["statements"]
            .as_object()
            .unwrap()
            .is_empty()
    );
}

#[cfg(unix)]
#[test]
fn sessions_must_stay_private_to_their_owner() {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let build = Build::new();
    // As with sudo: the directory exists before (privileged) initialization.
    fs::create_dir(&build.session).unwrap();
    let root = unsafe { libc::geteuid() } == 0;
    if root {
        std::os::unix::fs::chown(&build.session, Some(65534), Some(65534)).unwrap();
    }
    build.init();
    let metadata = fs::metadata(&build.session).unwrap();
    assert_eq!(metadata.uid(), unsafe { libc::geteuid() });
    assert_eq!(metadata.mode() & 0o777, 0o700);
    build.write("report.txt", b"report");
    build.write("metadata.json", br#"{"name":"Report"}"#);
    let add = ["output", "add", "report.txt", "--metadata", "metadata.json"];
    build.run(&add);
    // A directory others can write to, or one owned by another user (e.g. a
    // replacement for a root-owned session), is refused.
    fs::set_permissions(&build.session, fs::Permissions::from_mode(0o770)).unwrap();
    assert!(!build.command(&add).status.success());
    fs::set_permissions(&build.session, fs::Permissions::from_mode(0o700)).unwrap();
    build.run(&add);
    if root {
        std::os::unix::fs::chown(&build.session, Some(65534), Some(65534)).unwrap();
        assert!(!build.command(&add).status.success());
    }
}

#[tokio::test]
async fn later_steps_attach_report_and_verified_credential_to_final_manifest() {
    let build = Build::new();
    build.init();
    build.write("input/code", b"repo");
    let input = build.run(&["cid", "compute", "input"]);
    build.write("report.json", br#"{"findings":["vulnerability"]}"#);
    build.write(
        "metadata.json",
        br#"{"name":"Trivy Report","assetType":"ScanReport"}"#,
    );
    let report = build.run(&[
        "output",
        "add",
        "report.json",
        "--metadata",
        "metadata.json",
    ]);
    let signer = SignerType::P256(P256Signer::import(&hex::decode(KEY).unwrap()).unwrap());
    let unsigned = integrity_vc::build_unsigned_with_eqty_contexts(
        "urn:uuid:12345678-1234-1234-1234-123456789012", &signer.get_did_doc().id,
        json!({"id":format!("urn:cid:{input}"),"component":{"type":"EvaluationReportV1","producer":"Trivy","result":"fail","report":format!("urn:cid:{report}")}}),
        Some("ComponentAttestation"), None, None, vec![],
    ).unwrap();
    let signed = integrity_vc::sign_vc(unsigned, signer, None).await.unwrap();
    let mut credential = serde_json::to_value(signed).unwrap();
    build.write("credential.json", &serde_json::to_vec(&credential).unwrap());
    let statement = build.run(&["credential", "add", "--file", "credential.json"]);
    let subject = json!({"id":format!("urn:cid:{input}"),"component":{"type":"EvaluationReportV1","producer":"Trivy","result":"fail","report":format!("urn:cid:{report}")}});
    build.write("subject.json", &serde_json::to_vec(&subject).unwrap());
    let issued = build.run(&[
        "credential",
        "issue",
        "--credential-type",
        "ComponentAttestation",
        "--subject",
        "subject.json",
    ]);
    build.write("output/result.txt", b"build output");
    let primary = build.run(&["cid", "compute", "output"]);
    build.run(&[
        "integrity",
        "add-computation-statement",
        "--input",
        &input,
        "--output",
        &primary,
    ]);
    let manifest = build.manifest();
    assert!(manifest["statements"].get(&statement).is_some());
    let issued_credential = &manifest["statements"][&issued]["credential"];
    assert!(
        issued_credential["type"]
            .as_array()
            .unwrap()
            .contains(&json!("ComponentAttestation"))
    );
    integrity_vc::verify_vc(&issued_credential.to_string(), None)
        .await
        .unwrap();
    assert!(manifest["blobs"].get(&report).is_some());
    let computation = manifest["statements"]
        .as_object()
        .unwrap()
        .values()
        .find(|s| s["@type"] == "ComputationRegistration")
        .unwrap();
    assert_eq!(
        computation["output"],
        json!([format!("urn:cid:{primary}"), format!("urn:cid:{report}")])
    );
    // Attachment verifies the proof before registering; a changed claim is refused.
    let subject = if credential["credentialSubject"].is_array() {
        &mut credential["credentialSubject"][0]
    } else {
        &mut credential["credentialSubject"]
    };
    subject["component"]["result"] = json!("pass");
    build.write("credential.json", &serde_json::to_vec(&credential).unwrap());
    assert!(
        !build
            .command(&["credential", "add", "--file", "credential.json"])
            .status
            .success()
    );
}

#[test]
fn import_and_merge_preserve_parent_statements_contexts_and_blobs() {
    let parent = Build::new();
    parent.init();
    parent.write("parent.txt", b"parent");
    let cid = parent.run(&["cid", "compute", "parent.txt", "--store", "true"]);
    let id = parent.run(&["integrity", "add-data-statement", "--data-cid", &cid]);
    let mut manifest = parent.manifest();
    manifest["contexts"]["https://example.test/context"] =
        json!({"@context":{"custom":"https://example.test/custom"}});
    let child = Build::new();
    child.init();
    child.write("parent.json", &serde_json::to_vec(&manifest).unwrap());
    child.run(&["manifest", "import", "--file", "parent.json"]);
    let generated = child.manifest();
    assert_eq!(generated["statements"][&id], manifest["statements"][&id]);
    assert_eq!(
        generated["contexts"]["https://example.test/context"],
        manifest["contexts"]["https://example.test/context"]
    );
    assert_eq!(generated["blobs"][&cid], manifest["blobs"][&cid]);
    child.run(&[
        "manifest",
        "merge",
        "parent.json",
        "manifest.json",
        "--out",
        "merged.json",
    ]);
    let merged: Value =
        serde_json::from_slice(&fs::read(child.temp.path().join("merged.json")).unwrap()).unwrap();
    assert_eq!(merged["statements"], generated["statements"]);
    // Imported blobs are content checked, rather than accepted under arbitrary filenames.
    manifest["blobs"][&cid] = json!(BASE64.encode(b"tampered"));
    child.write("bad.json", &serde_json::to_vec(&manifest).unwrap());
    assert!(
        !child
            .command(&["manifest", "import", "--file", "bad.json"])
            .status
            .success()
    );
}

#[tokio::test]
async fn notary_protocol_signs_and_carries_tee_credentials_and_evidence() {
    use integrity_lineage_models::models::statements::VcStatement;
    let signer = SignerType::P256(P256Signer::import(&hex::decode(KEY).unwrap()).unwrap());
    let evidence = b"TEE evidence";
    let evidence_cid = integrity_cid::blake3::blake3_cid_raw_binary(evidence).unwrap();
    let unsigned = integrity_vc::build_unsigned_with_eqty_contexts(
        "urn:uuid:12345678-1234-1234-1234-123456789013",
        &signer.get_did_doc().id,
        json!({"id":signer.get_did_doc().id,"identity":{"type":"VCompTpmV1"}}),
        Some("IdentityAttestation"),
        None,
        None,
        vec![json!({"type":"TestEvidence","report":format!("urn:cid:{evidence_cid}")})],
    )
    .unwrap();
    let signed = integrity_vc::sign_vc(unsigned, signer.clone(), None)
        .await
        .unwrap();
    let tee = VcStatement::create(
        serde_json::from_value(serde_json::to_value(signed).unwrap()).unwrap(),
        signer.get_did_doc().id,
        None,
    )
    .await
    .unwrap();
    let tee_id = tee.get_id();
    let mut statements = serde_json::Map::new();
    statements.insert(tee_id.clone(), serde_json::to_value(tee).unwrap());
    let mut blobs = serde_json::Map::new();
    blobs.insert(evidence_cid.clone(), json!(BASE64.encode(evidence)));
    let notary = MockNotary::start(json!({"statements":statements,"blobs":blobs}));
    let build = Build::new();
    build.run(&[
        "init",
        "--signer",
        "vcomp-notary",
        "--notary-url",
        &notary.url,
    ]);
    build.write("data.txt", b"data");
    let cid = build.run(&["cid", "compute", "data.txt"]);
    build.run(&["integrity", "add-data-statement", "--data-cid", &cid]);
    let computation = build.run(&[
        "integrity",
        "add-computation-statement",
        "--input",
        &cid,
        "--output",
        &cid,
    ]);
    build.write(
        "subject.json",
        br#"{"id":"did:example:runner","claim":"notary issuance"}"#,
    );
    let issued = build.run(&[
        "credential",
        "issue",
        "--credential-type",
        "ExampleAttestation",
        "--subject",
        "subject.json",
    ]);
    let manifest = build.manifest();
    assert!(manifest["statements"].get(&issued).is_some());
    assert_eq!(
        manifest["statements"][&computation]["operatedBy"],
        "did:example:operator"
    );
    assert_eq!(
        manifest["statements"][&computation]["executedOn"],
        "did:example:runner"
    );
    assert!(manifest["statements"].get(&tee_id).is_some());
    assert_eq!(
        BASE64
            .decode(manifest["blobs"][&evidence_cid].as_str().unwrap())
            .unwrap(),
        evidence
    );
    for value in manifest["statements"].as_object().unwrap().values() {
        if value["@type"] == "CredentialRegistration" {
            integrity_vc::verify_vc(&value["credential"].to_string(), None)
                .await
                .unwrap();
        }
    }
    build.write("predicate.json", b"{}");
    build.run(&[
        "in-toto-attestation",
        "sign",
        "--subject-name",
        "build_output",
        "--subject-cid",
        &cid,
        "--predicate-type",
        "https://slsa.dev/provenance/v1",
        "--predicate",
        "predicate.json",
        "--out",
        "dsse.json",
    ]);
    let dsse =
        serde_json::from_slice(&fs::read(build.temp.path().join("dsse.json")).unwrap()).unwrap();
    verify_dsse(&dsse);
}

/// Implements the existing notary HTTP contract with an actual P-256 signer.
/// This validates integration, without pretending to validate TEE hardware.
struct MockNotary {
    url: String,
    stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl MockNotary {
    fn start(registration: Value) -> Self {
        use p256::ecdsa::{Signature, SigningKey, signature::Signer};
        use std::{
            io::{Read, Write},
            net::TcpListener,
            sync::{
                Arc,
                atomic::{AtomicBool, Ordering},
            },
        };
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let stop = Arc::new(AtomicBool::new(false));
        let stopping = stop.clone();
        let thread = std::thread::spawn(move || {
            let key = SigningKey::from_slice(&hex::decode(KEY).unwrap()).unwrap();
            for connection in listener.incoming() {
                let mut stream = connection.unwrap();
                if stopping.load(Ordering::SeqCst) {
                    break;
                }
                stream
                    .set_read_timeout(Some(std::time::Duration::from_secs(5)))
                    .unwrap();
                let mut request = Vec::new();
                let header_end = loop {
                    let mut buf = [0; 4096];
                    let n = stream.read(&mut buf).unwrap();
                    assert!(n > 0);
                    request.extend_from_slice(&buf[..n]);
                    if let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") {
                        break end + 4;
                    }
                };
                let header = String::from_utf8(request[..header_end].to_vec()).unwrap();
                let length: usize = header
                    .lines()
                    .find_map(|line| {
                        line.to_ascii_lowercase()
                            .strip_prefix("content-length:")
                            .map(|v| v.trim().parse().unwrap())
                    })
                    .unwrap_or(0);
                while request.len() < header_end + length {
                    let mut buf = [0; 4096];
                    let n = stream.read(&mut buf).unwrap();
                    assert!(n > 0);
                    request.extend_from_slice(&buf[..n]);
                }
                let path = header.split_whitespace().nth(1).unwrap();
                let response = match path {
                    "/v1/public_key" => json!({"public_key":hex::encode(key.verifying_key().to_encoded_point(true).as_bytes())}),
                    "/get_dids" => json!({"operatedBy":"did:example:operator","executedOn":"did:example:runner"}),
                    "/v1/did_registration" => registration.clone(),
                    "/v1/sign" => {
                        let body: Value = serde_json::from_slice(&request[header_end..]).unwrap();
                        let bytes = hex::decode(body["data"].as_str().unwrap()).unwrap();
                        let signature: Signature = key.sign(&bytes);
                        json!({"signature":hex::encode(signature.to_bytes())})
                    }
                    _ => panic!("unexpected notary request: {path}"),
                }.to_string();
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()).unwrap();
            }
        });
        Self {
            url,
            stop,
            thread: Some(thread),
        }
    }
}

impl Drop for MockNotary {
    fn drop(&mut self) {
        self.stop.store(true, std::sync::atomic::Ordering::SeqCst);
        let _ = std::net::TcpStream::connect(self.url.trim_start_matches("http://"));
        self.thread.take().unwrap().join().unwrap();
    }
}

#[tokio::test]
async fn credentials_must_be_signed_by_their_issuer() {
    let build = Build::new();
    build.init();
    let signer = SignerType::P256(P256Signer::import(&hex::decode(KEY).unwrap()).unwrap());
    let unsigned = integrity_vc::build_unsigned_with_eqty_contexts(
        "urn:uuid:12345678-1234-1234-1234-123456789013",
        "did:key:zDnaevowDaPgCDKB2YQSymVjqhtEFmRS2h53WxsJajUaqpTqA",
        json!({"id":"urn:cid:subject"}),
        Some("ComponentAttestation"),
        None,
        None,
        vec![],
    )
    .unwrap();
    let signed = integrity_vc::sign_vc(unsigned, signer, None).await.unwrap();
    build.write("foreign.json", &serde_json::to_vec(&signed).unwrap());
    let result = build.command(&[
        "--append-only",
        "credential",
        "add",
        "--file",
        "foreign.json",
    ]);
    assert!(
        !result.status.success(),
        "a credential naming another issuer must be refused"
    );
    assert!(String::from_utf8_lossy(&result.stderr).contains("issuer"));
    assert!(
        build.manifest()["statements"]
            .as_object()
            .unwrap()
            .is_empty()
    );
}

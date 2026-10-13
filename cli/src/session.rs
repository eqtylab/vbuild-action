//! Only the local orchestration used by vbuild-action is adapted from eqty-cli:
//! CID storage, statement registration and manifest assembly. Protocol and
//! cryptographic implementations stay in the feature-selected Integrity crates.
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use integrity_cid::{
    blake3::blake3_cid,
    iroh::{CidIgnoreConfig, HashingConfig, compute_dir_cid, compute_file_cid},
    jcs::compute_jcs_cid,
    strip_urn_cid,
};
use integrity_lineage_models::models::{
    manifest::{Manifest, generate_manifest},
    statements::{
        ComputationStatement, DataStatement, MetadataStatement, Statement, StatementTrait,
        VcStatement,
    },
};
use integrity_signer::{P256Signer, SignerType, VCompNotarySigner};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::Value;

use crate::Signer;

pub struct Session {
    pub root: PathBuf,
}

impl Session {
    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }

    pub async fn init(&self, signer: Signer, notary_url: &str) -> Result<()> {
        ensure!(
            !self.root.join("signer.json").exists(),
            "session is already initialized"
        );
        fs::create_dir_all(&self.root)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::{MetadataExt, PermissionsExt};
            // With sudo, the action creates the directory as the runner user and
            // the CLI initializes it as root. Take ownership so later unprivileged
            // steps cannot rename or replace the records inside it.
            // SAFETY: geteuid/getegid have no preconditions and cannot fail.
            let (uid, gid) = unsafe { (libc::geteuid(), libc::getegid()) };
            if fs::metadata(&self.root)?.uid() != uid {
                std::os::unix::fs::chown(&self.root, Some(uid), Some(gid))
                    .context("take ownership of the session directory")?;
            }
            fs::set_permissions(&self.root, fs::Permissions::from_mode(0o700))?;
        }
        let signer = match signer {
            Signer::SoftKey => {
                let key = std::env::var("VBUILD_SOFT_KEY")
                    .context("VBUILD_SOFT_KEY is required for soft-key signing")?;
                let bytes = hex::decode(key).context("soft-key must be hex-encoded")?;
                ensure!(bytes.len() == 32, "soft-key must be 32 bytes");
                p256::SecretKey::from_slice(&bytes)
                    .map_err(|_| anyhow::anyhow!("invalid P-256 soft-key"))?;
                SignerType::P256(P256Signer::import(&bytes)?)
            }
            Signer::VcompNotary => {
                SignerType::VCompNotarySigner(VCompNotarySigner::create(notary_url, None).await?)
            }
        };
        write_json(&self.root.join("signer.json"), &signer)?;
        Ok(())
    }

    /// Refuse a session directory that another user could have replaced or
    /// can modify, e.g. one swapped in for a root-owned sudo session.
    pub fn ensure_private(&self) -> Result<()> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let metadata = fs::symlink_metadata(&self.root)
                .with_context(|| format!("open session {}", self.root.display()))?;
            // SAFETY: geteuid has no preconditions and cannot fail.
            let uid = unsafe { libc::geteuid() };
            ensure!(
                metadata.is_dir() && metadata.uid() == uid && metadata.mode() & 0o077 == 0,
                "session directory must be a private directory owned by the current user"
            );
        }
        Ok(())
    }

    pub fn signer(&self) -> Result<SignerType> {
        read_json(&self.root.join("signer.json")).context("initialize a VBuild session first")
    }

    fn did(&self) -> Result<String> {
        Ok(self.signer()?.get_did_doc().id)
    }

    fn blob_path(&self, cid: &str) -> Result<PathBuf> {
        Ok(self.root.join("blobs").join(cid_key(cid)?))
    }

    fn store_blob(&self, cid: &str, bytes: &[u8]) -> Result<()> {
        let cid_value: cid::Cid = cid_key(cid)?.parse()?;
        ensure!(
            blake3_cid(cid_value.codec(), bytes)? == cid_value.to_string(),
            "blob CID mismatch"
        );
        self.append(&self.blob_path(cid)?, bytes)
    }

    pub async fn compute_cid(&self, path: &Path, store: bool) -> Result<String> {
        // The action includes hidden files and honors .cidignore, not .gitignore.
        // Collections and their metadata are always stored, even when member
        // file bodies aren't embedded (the existing action's behavior).
        let hashing = HashingConfig {
            multithread: true,
            memory_map: true,
        };
        if path.is_dir() {
            let result = compute_dir_cid(
                path,
                hashing,
                CidIgnoreConfig {
                    include_hidden_files: true,
                    ..Default::default()
                },
            )
            .await?;
            self.store_blob(&result.collection.cid, &result.collection.blob)?;
            self.store_blob(&result.meta.cid, &result.meta.blob)?;
            if store {
                for (name, cid) in result.file_hashes {
                    self.store_blob(&cid, &fs::read(path.join(name))?)?;
                }
            }
            Ok(result.collection.cid)
        } else {
            let cid = compute_file_cid(path, hashing).await?.cid;
            if store {
                self.store_blob(&cid, &fs::read(path)?)?;
            }
            Ok(cid)
        }
    }

    fn save_statement(&self, statement: &Statement) -> Result<String> {
        let id = statement.get_id();
        let path = self
            .root
            .join("statements")
            .join(format!("{}.json", cid_key(&id)?));
        let value = serde_json::to_value(statement)?;
        if path.exists() {
            ensure!(
                read_json::<Value>(&path)? == value,
                "cannot replace an existing statement"
            );
        } else {
            self.append(&path, &serde_json::to_vec_pretty(&value)?)?;
        }
        Ok(id)
    }

    async fn register(&self, statement: Statement) -> Result<String> {
        let id = statement.get_id();
        // Preserve the bare VC attached to each data/metadata/computation statement.
        let signed = integrity_vc::issue_vc(&id, self.signer()?).await?;
        let credential = serde_json::from_value(serde_json::to_value(signed)?)?;
        let vc = VcStatement::create(credential, self.did()?, None).await?;
        self.save_statement(&statement)?;
        self.save_statement(&Statement::CredentialRegistration(vc))?;
        Ok(id)
    }

    pub async fn add_data(&self, cid: String) -> Result<String> {
        cid_key(&cid)?;
        self.register(Statement::DataRegistration(
            DataStatement::create(vec![cid], self.did()?, None).await?,
        ))
        .await
    }

    pub async fn add_metadata(&self, subject: String, metadata: Value) -> Result<String> {
        ensure!(metadata.is_object(), "metadata must be a JSON object");
        let (cid, bytes) = compute_jcs_cid(&metadata)?;
        self.store_blob(&cid, &bytes)?;
        self.register(Statement::MetadataRegistration(
            MetadataStatement::create(subject, cid, self.did()?, None).await?,
        ))
        .await
    }

    pub async fn add_computation(&self, input: Vec<String>, output: Vec<String>) -> Result<String> {
        let mut input = input
            .iter()
            .map(|cid| cid_key(cid))
            .collect::<Result<Vec<_>>>()?;
        for cid in self.tracked_cids("inputs")? {
            if !input.contains(&cid) {
                input.push(cid);
            }
        }
        let output = self.output_cids(output)?;
        let signer = self.signer()?;
        let did = signer.get_did_doc().id;
        let (operated_by, executed_on) = match &signer {
            SignerType::VCompNotarySigner(s) => (
                s.operated_by.clone().unwrap_or(did.clone()),
                s.executed_on.clone(),
            ),
            _ => (did.clone(), None),
        };
        self.register(Statement::ComputationRegistration(
            ComputationStatement::create(None, input, output, operated_by, executed_on, did, None)
                .await?,
        ))
        .await
    }

    /// Computation and provenance share the same complete set of output CIDs.
    pub fn output_cids(&self, mut output: Vec<String>) -> Result<Vec<String>> {
        output.extend(self.tracked_cids("outputs")?);
        let mut normalized = Vec::new();
        for cid in output {
            let cid = cid_key(&cid)?;
            if !normalized.contains(&cid) {
                normalized.push(cid);
            }
        }
        Ok(normalized)
    }

    pub async fn add_credential(&self, credential: integrity_vc::Credential) -> Result<String> {
        let vc = VcStatement::create(credential, self.did()?, None).await?;
        self.save_statement(&Statement::CredentialRegistration(vc))
    }

    pub fn add_output(&self, cid: &str) -> Result<()> {
        // One file per output avoids a shared append/read-modify-write ledger.
        self.append(&self.root.join("outputs").join(cid_key(cid)?), b"")
    }

    pub fn add_input(&self, cid: &str) -> Result<()> {
        self.append(&self.root.join("inputs").join(cid_key(cid)?), b"")
    }

    fn tracked_cids(&self, directory: &str) -> Result<Vec<String>> {
        let dir = self.root.join(directory);
        if !dir.exists() {
            return Ok(vec![]);
        }
        record_entries(&dir)?
            .into_iter()
            .map(|(name, _)| cid_key(&name))
            .collect()
    }

    /// Create a record without replacing an existing one. The temporary file
    /// is staged outside the record directories, so an interrupted write never
    /// leaves a partial record where finalization enumerates them.
    fn append(&self, path: &Path, bytes: &[u8]) -> Result<()> {
        use std::io::Write;
        let parent = path.parent().context("record has no parent directory")?;
        fs::create_dir_all(parent)?;
        let staging = self.root.join(STAGING_DIR);
        fs::create_dir_all(&staging)?;
        let mut file = tempfile::NamedTempFile::new_in(staging)?;
        file.write_all(bytes)?;
        match file.persist_noclobber(path) {
            Ok(_) => Ok(()),
            Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {
                ensure!(
                    fs::read(path)? == bytes,
                    "cannot replace an existing session record"
                );
                Ok(())
            }
            Err(error) => Err(error.error.into()),
        }
    }

    pub fn import(&self, manifest: Manifest) -> Result<()> {
        ensure!(
            manifest.version == "3",
            "only manifest version 3 is supported"
        );
        for (id, statement) in &manifest.statements {
            ensure!(
                id == &statement.get_id(),
                "statement key does not match its ID"
            );
            cid_key(id)?;
        }
        for (cid, blob) in &manifest.blobs {
            self.store_blob(cid, &BASE64.decode(blob)?)?;
        }
        for statement in manifest.statements.values() {
            self.save_statement(statement)?;
        }
        let path = self.root.join("contexts.json");
        let mut contexts: HashMap<String, Value> = if path.exists() {
            read_json(&path)?
        } else {
            HashMap::new()
        };
        contexts.extend(manifest.contexts);
        write_json(&path, &contexts)?;
        Ok(())
    }

    pub async fn generate(&self) -> Result<Manifest> {
        if let SignerType::VCompNotarySigner(signer) = self.signer()? {
            // The notary supplies the TEE DID/credential statements and evidence.
            for statement in signer.credentials.unwrap_or_default().values() {
                self.save_statement(&serde_json::from_value(statement.clone())?)?;
            }
            for (cid, blob) in signer.did_blobs.unwrap_or_default() {
                self.store_blob(&cid, &blob)?;
            }
        }
        let statements_dir = self.root.join("statements");
        let mut statements = vec![];
        if statements_dir.exists() {
            for (_, path) in record_entries(&statements_dir)? {
                statements.push(read_json(&path)?);
            }
        }
        let mut blobs = HashMap::new();
        let blobs_dir = self.root.join("blobs");
        if blobs_dir.exists() {
            for (cid, path) in record_entries(&blobs_dir)? {
                blobs.insert(cid, BASE64.encode(fs::read(path)?));
            }
        }
        let mut manifest = generate_manifest(true, statements, blobs).await?;
        let contexts = self.root.join("contexts.json");
        if contexts.exists() {
            manifest
                .contexts
                .extend(read_json::<HashMap<String, Value>>(&contexts)?);
        }
        Ok(manifest)
    }

    pub fn add_stored_blob(&self, manifest: &mut Manifest, cid: &str) -> Result<()> {
        let key = cid_key(cid)?;
        let bytes =
            fs::read(self.blob_path(&key)?).context("blob is not stored in this session")?;
        let parsed: cid::Cid = key.parse()?;
        ensure!(
            blake3_cid(parsed.codec(), &bytes)? == key,
            "stored blob CID mismatch"
        );
        manifest.blobs.insert(key, BASE64.encode(bytes));
        Ok(())
    }
}

/// Holds in-progress record writes; never enumerated as records.
const STAGING_DIR: &str = ".staging";

/// Records in a session directory. Dot-prefixed names are never records (CIDs
/// and statement files don't start with a dot), so temporary files left by an
/// interrupted write, including ones from older sessions, are skipped.
fn record_entries(dir: &Path) -> Result<Vec<(String, PathBuf)>> {
    let mut records = vec![];
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| anyhow::anyhow!("invalid record filename in {}", dir.display()))?;
        if !name.starts_with('.') {
            records.push((name, entry.path()));
        }
    }
    Ok(records)
}

fn cid_key(value: &str) -> Result<String> {
    Ok(strip_urn_cid(value)
        .parse::<cid::Cid>()
        .context("invalid CID")?
        .to_string())
}

pub fn read_json<T: DeserializeOwned>(path: &Path) -> Result<T> {
    serde_json::from_slice(&fs::read(path).with_context(|| format!("read {}", path.display()))?)
        .with_context(|| format!("parse {}", path.display()))
}

pub fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    write_bytes(path, &serde_json::to_vec_pretty(value)?)
}

pub fn write_output_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    // Public manifest/DSSE files must be readable by the unprivileged JS action
    // when the CLI runs with sudo. Private session files remain mode 0600.
    write_bytes_with_mode(path, &serde_json::to_vec_pretty(value)?, true)
}

fn write_bytes(path: &Path, bytes: &[u8]) -> Result<()> {
    write_bytes_with_mode(path, bytes, false)
}

fn write_bytes_with_mode(path: &Path, bytes: &[u8], public: bool) -> Result<()> {
    use std::io::Write;
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    fs::create_dir_all(parent)?;
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    file.write_all(bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = if public { 0o644 } else { 0o600 };
        file.as_file()
            .set_permissions(fs::Permissions::from_mode(mode))?;
    }
    #[cfg(not(unix))]
    let _ = public;
    file.persist(path).map_err(|error| error.error)?;
    Ok(())
}

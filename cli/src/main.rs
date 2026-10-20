mod session;

use std::{path::PathBuf, sync::Arc};

use anyhow::{Context, Result, ensure};
use clap::{Parser, Subcommand, ValueEnum};
use integrity_intoto_attestation::{Predicate, PredicateType, Subject, sign_intoto_attestation};
use integrity_lineage_models::models::manifest::{Manifest, merge_async};
use session::{Session, read_json, write_output_json};

/// The manifest operations used by vbuild-action. State belongs to one action invocation.
#[derive(Parser)]
#[command(version)]
struct Args {
    #[arg(long, global = true, env = "VBUILD_SESSION")]
    session: Option<PathBuf>,
    /// Restrict the workflow-facing interface to appending evidence.
    #[arg(long, global = true)]
    append_only: bool,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Initialize the invocation's signer and local store.
    Init {
        #[arg(long, value_enum)]
        signer: Signer,
        #[arg(long, default_value = "http://127.0.0.1:8066")]
        notary_url: String,
    },
    #[command(subcommand)]
    Cid(CidCommand),
    #[command(subcommand)]
    Integrity(IntegrityCommand),
    #[command(subcommand)]
    Manifest(ManifestCommand),
    #[command(subcommand)]
    InTotoAttestation(AttestationCommand),
    /// Register a named, embedded output for the final computation.
    #[command(subcommand)]
    Output(OutputCommand),
    /// Register a named, embedded input such as an immutable image descriptor.
    #[command(subcommand)]
    Input(OutputCommand),
    /// Issue or attach a credential without interpreting its claims.
    #[command(subcommand)]
    Credential(CredentialCommand),
}

#[derive(Clone, Copy, ValueEnum)]
enum Signer {
    SoftKey,
    VcompNotary,
}

#[derive(Subcommand)]
enum CidCommand {
    Compute {
        path: PathBuf,
        #[arg(long, default_value_t = false, action = clap::ArgAction::Set)]
        store: bool,
    },
}

#[derive(Subcommand)]
enum IntegrityCommand {
    #[command(name = "add-data-statement")]
    Data {
        #[arg(long)]
        data_cid: String,
    },
    #[command(name = "add-metadata-statement")]
    Metadata {
        #[arg(long)]
        subject: String,
        #[arg(long)]
        metadata: PathBuf,
    },
    #[command(name = "add-computation-statement")]
    Computation {
        #[arg(long, value_delimiter = ',')]
        input: Vec<String>,
        #[arg(long, value_delimiter = ',')]
        output: Vec<String>,
    },
}

#[derive(Subcommand)]
enum ManifestCommand {
    Generate {
        #[arg(long)]
        file: PathBuf,
    },
    Import {
        #[arg(long)]
        file: PathBuf,
    },
    Merge {
        a: PathBuf,
        b: PathBuf,
        #[arg(long)]
        out: PathBuf,
    },
    AddStoredBlob {
        cid: String,
        manifest: PathBuf,
        #[arg(long)]
        out: PathBuf,
    },
}

#[derive(Subcommand)]
enum AttestationCommand {
    Sign {
        #[arg(long)]
        subject_name: String,
        #[arg(long)]
        subject_cid: String,
        #[arg(long)]
        predicate_type: String,
        #[arg(long)]
        predicate: PathBuf,
        #[arg(long)]
        out: PathBuf,
    },
}

#[derive(Subcommand)]
enum OutputCommand {
    Add {
        path: PathBuf,
        #[arg(long)]
        metadata: PathBuf,
    },
}

#[derive(Subcommand)]
enum CredentialCommand {
    /// Sign a caller-supplied JSON subject and register the typed credential.
    Issue {
        #[arg(long)]
        credential_type: String,
        #[arg(long)]
        subject: PathBuf,
    },
    Add {
        #[arg(long)]
        file: PathBuf,
    },
}

/// Credential types only the action's own signer setup supplies (the notary's
/// hardware/workload identity). Workflow steps can't issue or attach them, so a
/// manifest's identity evidence can't be self-asserted under the build DID.
const RESERVED_CREDENTIAL_TYPES: &[&str] = &["IdentityAttestation"];

fn ensure_unreserved_type(credential_type: &str) -> Result<()> {
    ensure!(
        !RESERVED_CREDENTIAL_TYPES.contains(&credential_type.trim()),
        "credential type {} is reserved for the action's signer",
        credential_type.trim()
    );
    Ok(())
}

/// verify_vc checks a proof under whichever key it names, so a credential that
/// names someone else as its issuer still verifies. Require its one proof to be
/// made with a key of the issuer's DID.
fn ensure_signed_by_issuer(credential: &serde_json::Value) -> Result<()> {
    let issuer = match credential.get("issuer") {
        Some(serde_json::Value::String(issuer)) => Some(issuer.as_str()),
        Some(issuer) => issuer.get("id").and_then(serde_json::Value::as_str),
        None => None,
    };
    let signer = credential
        .get("proof")
        .and_then(|proof| proof.get("verificationMethod"))
        .and_then(serde_json::Value::as_str)
        .map(|method| method.split('#').next().unwrap_or_default());
    ensure!(
        issuer.is_some() && issuer == signer,
        "the credential's proof was not made with a key of its issuer"
    );
    Ok(())
}

#[tokio::main]
async fn main() {
    if let Err(error) = run(Args::parse()).await {
        eprintln!("vbuild-cli: {error:#}");
        std::process::exit(1);
    }
}

async fn run(args: Args) -> Result<()> {
    if args.append_only {
        ensure!(
            matches!(
                &args.command,
                Command::Input(_) | Command::Output(_) | Command::Credential(_)
            ),
            "the workflow interface only allows input add, output add, credential issue, and credential add"
        );
    }
    let session = Session::new(
        args.session
            .context("--session or VBUILD_SESSION is required")?,
    );
    if !matches!(args.command, Command::Init { .. }) {
        session.ensure_private()?;
    }
    match args.command {
        Command::Init { signer, notary_url } => {
            session.init(signer, &notary_url).await?;
        }
        Command::Cid(CidCommand::Compute { path, store }) => {
            println!("{}", session.compute_cid(&path, store).await?);
        }
        Command::Integrity(command) => {
            let id = match command {
                IntegrityCommand::Data { data_cid } => session.add_data(data_cid).await?,
                IntegrityCommand::Metadata { subject, metadata } => {
                    session.add_metadata(subject, read_json(&metadata)?).await?
                }
                IntegrityCommand::Computation { input, output } => {
                    ensure!(
                        !input.is_empty() && !output.is_empty(),
                        "input and output are required"
                    );
                    session.add_computation(input, output).await?
                }
            };
            println!("{id}");
        }
        Command::Manifest(command) => match command {
            ManifestCommand::Generate { file } => {
                write_output_json(&file, &session.generate().await?)?;
            }
            ManifestCommand::Import { file } => session.import(read_json(&file)?)?,
            ManifestCommand::Merge { a, b, out } => {
                write_output_json(&out, &merge_async(read_json(&a)?, read_json(&b)?).await?)?;
            }
            ManifestCommand::AddStoredBlob { cid, manifest, out } => {
                let mut manifest: Manifest = read_json(&manifest)?;
                session.add_stored_blob(&mut manifest, &cid)?;
                write_output_json(&out, &manifest)?;
            }
        },
        Command::InTotoAttestation(AttestationCommand::Sign {
            subject_name,
            subject_cid,
            predicate_type,
            predicate,
            out,
        }) => {
            let subjects = session
                .output_cids(vec![subject_cid.clone()])?
                .into_iter()
                .map(|cid| {
                    Ok(Subject {
                        name: if cid == subject_cid {
                            subject_name.clone()
                        } else {
                            format!("urn:cid:{cid}")
                        },
                        digest: integrity_intoto_attestation::digest_from_cid(&cid)?,
                    })
                })
                .collect::<Result<Vec<_>>>()?;
            let statement = integrity_intoto_attestation::Statement {
                subject: subjects,
                predicate: Predicate {
                    predicate_type: PredicateType::Other(predicate_type),
                    predicate: read_json(&predicate)?,
                },
            };
            let dsse = sign_intoto_attestation(statement, Arc::new(session.signer()?)).await?;
            let value: serde_json::Value = serde_json::from_str(&dsse)?;
            write_output_json(&out, &value)?;
        }
        Command::Output(OutputCommand::Add { path, metadata }) => {
            let metadata = read_json(&metadata)?;
            let cid = session.compute_cid(&path, true).await?;
            session.add_data(cid.clone()).await?;
            session.add_metadata(cid.clone(), metadata).await?;
            session.add_output(&cid)?;
            println!("{cid}");
        }
        Command::Input(OutputCommand::Add { path, metadata }) => {
            let metadata = read_json(&metadata)?;
            let cid = session.compute_cid(&path, true).await?;
            session.add_data(cid.clone()).await?;
            session.add_metadata(cid.clone(), metadata).await?;
            session.add_input(&cid)?;
            println!("{cid}");
        }
        Command::Credential(CredentialCommand::Add { file }) => {
            let value: serde_json::Value = read_json(&file)?;
            if args.append_only {
                let types = match value.get("type") {
                    Some(serde_json::Value::Array(types)) => types.iter().collect(),
                    Some(other) => vec![other],
                    None => vec![],
                };
                for credential_type in types {
                    ensure_unreserved_type(credential_type.as_str().unwrap_or_default())?;
                }
            }
            integrity_vc::verify_vc(&serde_json::to_string(&value)?, None)
                .await
                .context("credential proof verification failed")?;
            ensure_signed_by_issuer(&value)?;
            println!(
                "{}",
                session
                    .add_credential(serde_json::from_value(value)?)
                    .await?
            );
        }
        Command::Credential(CredentialCommand::Issue {
            credential_type,
            subject,
        }) => {
            ensure!(
                !credential_type.trim().is_empty(),
                "credential type is required"
            );
            ensure_unreserved_type(&credential_type)?;
            let subject: serde_json::Value = read_json(&subject)?;
            ensure!(
                subject.is_object() && subject.get("id").and_then(|v| v.as_str()).is_some(),
                "credential subject must be an object with an id"
            );
            let signer = session.signer()?;
            let unsigned = integrity_vc::build_unsigned_with_eqty_contexts(
                &format!("urn:uuid:{}", uuid::Uuid::new_v4()),
                &signer.get_did_doc().id,
                subject,
                Some(&credential_type),
                Some(chrono::Utc::now()),
                None,
                vec![],
            )?;
            let signed = integrity_vc::sign_vc(unsigned, signer, None).await?;
            println!(
                "{}",
                session
                    .add_credential(serde_json::from_value(serde_json::to_value(signed)?)?)
                    .await?
            );
        }
    }
    Ok(())
}

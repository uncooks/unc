use serde_json::Value;
use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::io::{Read, Write};
use unc_runtime::kbs::{
    attester::SoftwareAttester,
    bootstrap::{unwrap_resource, ResourceResponse},
    client::{ControlPlaneKbs, KbsClient},
    envelope,
    key_store::AccountKeyStore,
};

fn write_json(output: &mut impl Write, value: &impl serde::Serialize) -> Result<(), String> {
    serde_json::to_writer(&mut *output, value).map_err(|_| "output failed")?;
    writeln!(output).map_err(|_| "output failed".into())
}

fn keygen(output: &mut impl Write) -> Result<(), String> {
    let (private, _) = envelope::generate_keypair();
    let broker = ControlPlaneKbs::from_private_key(
        private.clone(),
        Box::new(SoftwareAttester::new("test".into())),
    )?;
    // Exercise the software evidence path.
    let _attestation = broker.attest();
    // This test tool deliberately exports its ephemeral private key.
    write_json(
        output,
        &serde_json::json!({
            "runtimePrivateKey": envelope::encode(&*private),
            "runtimePublicKey": broker.runtime_public_key(),
        }),
    )
}

fn open_input(mut input: impl Read, output: &mut impl Write) -> Result<(), String> {
    let mut text = String::new();
    input
        .read_to_string(&mut text)
        .map_err(|_| "input read failed")?;
    let v: Value = serde_json::from_str(&text).map_err(|_| "invalid input")?;
    let private = envelope::key_bytes(
        v["runtimePrivateKey"]
            .as_str()
            .ok_or("missing runtime private key")?,
    )?;
    let resource: ResourceResponse =
        serde_json::from_value(v["resource"].clone()).map_err(|_| "invalid resource")?;
    let mut keys = AccountKeyStore::default();
    unwrap_resource(&private, resource, &mut keys)?;
    let mut counts = BTreeMap::new();
    for item in v["envelopes"].as_array().ok_or("missing envelopes")? {
        let envelope = serde_json::from_value(item.get("envelope").unwrap_or(item).clone())
            .map_err(|_| "invalid envelope")?;
        let _opened = keys.open(&envelope)?;
        *counts
            .entry(item["name"].as_str().unwrap_or("envelope").to_owned())
            .or_insert(0usize) += 1;
    }
    write_json(output, &counts)
}

fn run(argument: Option<&OsStr>, output: &mut impl Write) -> Result<(), String> {
    match argument {
        Some(argument) if argument == "keygen" => keygen(output),
        Some(path) => open_input(
            std::fs::File::open(path).map_err(|_| "input read failed")?,
            output,
        ),
        None => open_input(std::io::stdin().lock(), output),
    }
}

fn main() {
    if run(
        std::env::args_os().nth(1).as_deref(),
        &mut std::io::stdout().lock(),
    )
    .is_err()
    {
        eprintln!("sealed secret verification failed");
        std::process::exit(1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_key_opens_rust_wrapped_release_from_file() {
        let mut generated = Vec::new();
        run(Some(OsStr::new("keygen")), &mut generated).unwrap();
        assert_eq!(generated.iter().filter(|byte| **byte == b'\n').count(), 1);
        let pair: Value = serde_json::from_slice(&generated).unwrap();
        let mut second = Vec::new();
        run(Some(OsStr::new("keygen")), &mut second).unwrap();
        assert_ne!(generated, second);
        let runtime_public =
            envelope::key_bytes(pair["runtimePublicKey"].as_str().unwrap()).unwrap();
        let runtime_private =
            envelope::key_bytes(pair["runtimePrivateKey"].as_str().unwrap()).unwrap();
        assert_eq!(
            envelope::public_key(&*runtime_private).unwrap(),
            *runtime_public
        );

        let account_private = [42; 32];
        let account_public = envelope::public_key(&account_private).unwrap();
        let kid = "fixture-account-key";
        let (enc, ct) = envelope::seal(
            &*runtime_public,
            &account_private,
            envelope::RELEASE_INFO,
            kid.as_bytes(),
        )
        .unwrap();
        let resource = serde_json::json!({
            "accountId":"fixture-account", "keys":[{
                "kid":kid,"status":"active","publicKey":envelope::encode(&account_public),"enc":enc,"ct":ct
            }]
        });
        let envelopes: Vec<_> = [
            ("git", "fixture-token"),
            ("env", "秘密\nvalue"),
            ("git", ""),
        ]
        .into_iter()
        .map(|(name, plaintext)| {
            let sealed = envelope::SealedEnvelope::seal(
                &account_public,
                kid,
                plaintext.as_bytes(),
                envelope::SecretBinding::new("runtime-env", "", name),
            )
            .unwrap();
            serde_json::json!({"name":name,"envelope":sealed})
        })
        .collect();
        let input = serde_json::to_vec(&serde_json::json!({"runtimePrivateKey":pair["runtimePrivateKey"],"resource":resource,"envelopes":envelopes})).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("release.json");
        std::fs::write(&path, &input).unwrap();
        let mut output = Vec::new();
        run(Some(path.as_os_str()), &mut output).unwrap();
        assert_eq!(
            String::from_utf8(output.clone()).unwrap(),
            "{\"env\":1,\"git\":2}\n"
        );
        let mut stdin_output = Vec::new();
        open_input(input.as_slice(), &mut stdin_output).unwrap();
        assert_eq!(output, stdin_output);

        let mut invalid: Value = serde_json::from_slice(&input).unwrap();
        invalid["envelopes"][0]["envelope"]["kid"] = serde_json::json!("missing");
        std::fs::write(&path, serde_json::to_vec(&invalid).unwrap()).unwrap();
        let mut failed_output = Vec::new();
        assert!(run(Some(path.as_os_str()), &mut failed_output).is_err());
        assert!(failed_output.is_empty());
    }
}

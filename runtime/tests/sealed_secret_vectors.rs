use serde_json::Value;
use unc_runtime::kbs::{
    attester::SoftwareAttester,
    client::{ControlPlaneKbs, HandshakeAck, KbsClient},
    envelope,
    key_store::AccountKeyStore,
};

fn vectors() -> Value {
    serde_json::from_str(include_str!("fixtures/sealed_secret_vectors.json")).unwrap()
}
#[test]
fn typescript_handshake_vectors_open_in_rust() {
    let v = vectors();
    let broker = ControlPlaneKbs::from_private_key(
        envelope::key_bytes(v["runtime"]["privateKey"].as_str().unwrap()).unwrap(),
        Box::new(SoftwareAttester::new("fixture-api".into())),
    )
    .unwrap();
    let ack: HandshakeAck = serde_json::from_value(v["handshakeAck"].clone()).unwrap();
    assert_eq!(
        ack.v,
        unc_runtime::wire::PROTOCOL_VERSION,
        "fixture handshake protocol version"
    );
    let proof = broker
        .accept_ack(
            ack.connection_id,
            ack,
            v["admissionProof"]["admissionToken"]
                .as_str()
                .unwrap()
                .into(),
        )
        .unwrap();
    let mut keys = AccountKeyStore::default();
    unc_runtime::kbs::bootstrap::unwrap_resource(
        &envelope::key_bytes(v["runtime"]["privateKey"].as_str().unwrap()).unwrap(),
        serde_json::from_value(v["resourceResponse"].clone()).unwrap(),
        &mut keys,
    )
    .unwrap();
    assert_eq!(serde_json::to_value(proof).unwrap(), v["admissionProof"]);
    assert_eq!(keys.len(), 2);
    keys.clear();
    assert!(keys.is_empty());
}

#[test]
fn typescript_secret_vectors_open_in_rust() {
    let v = vectors();
    let mut keys = AccountKeyStore::default();
    for (name, status) in [
        ("account", unc_runtime::kbs::client::KeyStatus::Active),
        ("retiring", unc_runtime::kbs::client::KeyStatus::Retiring),
    ] {
        let account = &v[name];
        keys.insert_released(
            account["accountId"].as_str().unwrap().into(),
            account["kid"].as_str().unwrap().into(),
            status,
            envelope::key_bytes(account["privateKey"].as_str().unwrap()).unwrap(),
        )
        .unwrap();
    }
    for case in v["envelopes"].as_array().unwrap() {
        let sealed: envelope::SealedEnvelope =
            serde_json::from_value(case["envelope"].clone()).unwrap();
        let binding: envelope::SecretBinding =
            serde_json::from_value(case["bind"].clone()).unwrap();
        sealed.validate_binding(&binding).unwrap();
        assert_eq!(
            keys.open(&sealed).unwrap().as_str(),
            case["plaintext"].as_str().unwrap(),
            "{}",
            case["name"]
        );
        let mut wrong = case["envelope"].clone();
        wrong["kid"] = serde_json::json!("absent");
        assert!(keys.open(&serde_json::from_value(wrong).unwrap()).is_err());
    }
    for case in v["negativeCases"].as_array().unwrap() {
        let decoded = serde_json::from_value(case["envelope"].clone());
        if case["name"] == "wrong-aad" {
            let env: envelope::SealedEnvelope = decoded.unwrap();
            let key = envelope::key_bytes(v["account"]["privateKey"].as_str().unwrap()).unwrap();
            assert!(envelope::open(
                &*key,
                &env.enc,
                &env.ct,
                envelope::SECRET_INFO,
                case["aad"].as_str().unwrap().as_bytes()
            )
            .is_err());
        } else {
            assert!(
                decoded.map(|env| keys.open(&env).is_err()).unwrap_or(true),
                "{}",
                case["name"]
            );
        }
    }
    let debug = format!("{keys:?}");
    assert!(!debug.contains(v["account"]["privateKey"].as_str().unwrap()));
    keys.clear();
    assert!(keys.is_empty());
}

#[test]
fn typescript_aad_vectors_match_rust() {
    let v = vectors();
    assert_eq!(
        v["info"]["secret"],
        std::str::from_utf8(envelope::SECRET_INFO).unwrap()
    );
    assert_eq!(
        v["info"]["release"],
        std::str::from_utf8(envelope::RELEASE_INFO).unwrap()
    );
    assert_eq!(
        v["info"]["pop"],
        std::str::from_utf8(envelope::POP_INFO).unwrap()
    );
    for case in v["envelopes"].as_array().unwrap() {
        let sealed: envelope::SealedEnvelope =
            serde_json::from_value(case["envelope"].clone()).unwrap();
        let binding: envelope::SecretBinding =
            serde_json::from_value(case["bind"].clone()).unwrap();
        assert_eq!(sealed.bind.as_ref(), Some(&binding));
        let aad_hex: String = binding
            .aad(&sealed.kid)
            .unwrap()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        assert_eq!(
            aad_hex,
            case["aadHex"].as_str().unwrap(),
            "{}",
            case["name"]
        );
    }
}

#[test]
fn typescript_canonicalization_vectors_match_rust() {
    let v = vectors();
    for case in v["canonicalizationCases"].as_array().unwrap() {
        let input = case["input"].as_str().unwrap();
        let ssh = case["ssh"].as_bool().unwrap_or(false);
        assert_eq!(
            envelope::canonical_secret_url(input, ssh).unwrap(),
            case["canonical"].as_str().unwrap(),
            "{input}"
        );
        assert_eq!(
            envelope::canonical_secret_origin(input, ssh).unwrap(),
            case["origin"].as_str().unwrap(),
            "{input}"
        );
    }
    for case in v["invalidCanonicalizationCases"].as_array().unwrap() {
        let input = case["input"].as_str().unwrap();
        let ssh = case["ssh"].as_bool().unwrap_or(false);
        assert!(
            envelope::canonical_secret_url(input, ssh).is_err(),
            "{input}"
        );
        assert!(
            envelope::canonical_secret_origin(input, ssh).is_err(),
            "{input}"
        );
    }
}

/// Trustee JWE headers round-trip through kbs-types before AAD is calculated.
#[test]
fn trustee_p256_jwe_decrypts_with_kbs_protocol() {
    use kbs_protocol::keypair::TeeKeyPair;
    use openssl::{
        aes::{wrap_key, AesKey},
        bn::{BigNum, BigNumContext},
        derive::Deriver,
        ec::{EcGroup, EcKey, EcPoint},
        nid::Nid,
        pkey::PKey,
        symm::{encrypt_aead, Cipher},
    };
    use serde_json::json;
    use unc_runtime::kbs::envelope::{decode, encode};
    let group = EcGroup::from_curve_name(Nid::X9_62_PRIME256V1).unwrap();
    let mut ctx = BigNumContext::new().unwrap();
    let scalar = BigNum::from_u32(1).unwrap();
    let mut point = EcPoint::new(&group).unwrap();
    point.mul_generator2(&group, &scalar, &mut ctx).unwrap();
    let ec = EcKey::from_private_components(&group, &scalar, &point).unwrap();
    let recipient = PKey::from_ec_key(ec).unwrap();
    let pem = String::from_utf8(recipient.private_key_to_pem_pkcs8().unwrap()).unwrap();
    let tee = TeeKeyPair::from_pem(&pem).unwrap();
    let ephemeral = PKey::from_ec_key(EcKey::generate(&group).unwrap()).unwrap();
    let epk = ephemeral.ec_key().unwrap();
    let mut x = BigNum::new().unwrap();
    let mut y = BigNum::new().unwrap();
    epk.public_key()
        .affine_coordinates_gfp(&group, &mut x, &mut y, &mut ctx)
        .unwrap();
    let header = json!({"alg":"ECDH-ES+A256KW","enc":"A256GCM","epk":{
        "kty":"EC","crv":"P-256","x":encode(&x.to_vec_padded(32).unwrap()),"y":encode(&y.to_vec_padded(32).unwrap())}});
    // ProtectedHeader has ordered struct fields followed by sorted flattened extras.
    let parsed: kbs_types::ProtectedHeader = serde_json::from_value(header).unwrap();
    let protected = encode(serde_json::to_string(&parsed).unwrap().as_bytes());
    let mut deriver = Deriver::new(&ephemeral).unwrap();
    deriver.set_peer(&recipient).unwrap();
    let z = deriver.derive_to_vec().unwrap();
    let alg = b"ECDH-ES+A256KW";
    let mut material = 1u32.to_be_bytes().to_vec();
    material.extend(&z);
    material.extend((alg.len() as u32).to_be_bytes());
    material.extend(alg);
    material.extend(0u32.to_be_bytes()); // PartyUInfo
    material.extend(0u32.to_be_bytes()); // PartyVInfo
    material.extend(256u32.to_be_bytes()); // SuppPubInfo keydatalen
    let kek = openssl::sha::sha256(&material);
    let cek = [42; 32];
    let mut wrapped = [0; 40];
    wrap_key(
        &AesKey::new_encrypt(&kek).unwrap(),
        None,
        &mut wrapped,
        &cek,
    )
    .unwrap();
    let iv = [3; 12];
    let challenge = [7; 32];
    let mut tag = [0; 16];
    let ciphertext = encrypt_aead(
        Cipher::aes_256_gcm(),
        &cek,
        Some(&iv),
        protected.as_bytes(),
        &challenge,
        &mut tag,
    )
    .unwrap();
    let response = json!({"protected":protected,"encrypted_key":encode(&wrapped),"iv":encode(&iv),"ciphertext":encode(&ciphertext),"tag":encode(&tag)});
    let response: kbs_types::Response = serde_json::from_value(response).unwrap();
    assert_eq!(
        response.protected.generate_aad().unwrap(),
        protected.as_bytes()
    );
    assert_eq!(
        decode(&protected).unwrap(),
        serde_json::to_vec(&response.protected).unwrap()
    );
    assert_eq!(tee.decrypt_response(response).unwrap(), challenge);
}

#[test]
fn typescript_trustee_jwe_opens_in_pinned_client() {
    use p256::{
        pkcs8::{EncodePrivateKey, LineEnding},
        SecretKey,
    };
    let vector = &vectors()["trusteePopChallenge"];
    let scalar = envelope::decode(vector["teePrivateKey"].as_str().unwrap()).unwrap();
    let secret = SecretKey::from_slice(&scalar).unwrap();
    let pem = secret.to_pkcs8_pem(LineEnding::LF).unwrap();
    let key = kbs_protocol::TeeKeyPair::from_pem(&pem).unwrap();
    let response: kbs_types::Response = serde_json::from_value(vector["jwe"].clone()).unwrap();
    assert_eq!(
        key.decrypt_response(response.clone()).unwrap(),
        envelope::decode(vector["plaintext"].as_str().unwrap()).unwrap()
    );
    let connection_id = uuid::Uuid::new_v4();
    let ack = || HandshakeAck {
        v: unc_runtime::wire::PROTOCOL_VERSION,
        kind: "handshakeAck".into(),
        connection_id,
        max_agent_file_bytes: 1024,
        pop_challenge: None,
        pop_challenge_jwe: Some(response.clone()),
    };
    let proof = unc_runtime::kbs::client::trustee_proof(connection_id, ack(), "token".into(), &key)
        .unwrap();
    assert_eq!(proof.pop.as_str(), vector["plaintext"].as_str().unwrap());
    assert!(unc_runtime::kbs::client::trustee_proof(
        uuid::Uuid::new_v4(),
        ack(),
        "token".into(),
        &key
    )
    .is_err());
    let mut tampered = ack();
    tampered.pop_challenge_jwe.as_mut().unwrap().tag[0] ^= 1;
    assert!(
        unc_runtime::kbs::client::trustee_proof(connection_id, tampered, "token".into(), &key)
            .is_err()
    );
}

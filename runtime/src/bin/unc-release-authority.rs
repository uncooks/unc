use clap::Parser;
use p256::ecdsa::SigningKey;
use std::{net::SocketAddr, path::PathBuf};
use unc_runtime::release_authority::{Authority, Config};
use zeroize::Zeroizing;
#[derive(Parser)]
struct Args {
    #[arg(long, default_value = "0.0.0.0:8081")]
    listen: SocketAddr,
    #[arg(long, default_value = "http://127.0.0.1:8080")]
    upstream: String,
    #[arg(long)]
    admin_token_file: PathBuf,
    #[arg(long)]
    token_key: PathBuf,
    #[arg(long)]
    state_dir: PathBuf,
    #[arg(long)]
    provision_allow_cidr: Vec<ipnet::IpNet>,
    #[arg(long)]
    trusted_proxy_cidr: Vec<ipnet::IpNet>,
    #[arg(long, default_value = "10")]
    provision_rate: f64,
    #[arg(long, default_value = "10000")]
    max_accounts: usize,
}
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args = Args::parse();
    let pem = Zeroizing::new(std::fs::read_to_string(args.token_key)?);
    // Trustee's token.key is SEC1 PEM; OpenSSL accepts both SEC1 and PKCS#8.
    let key = openssl::pkey::PKey::private_key_from_pem(pem.as_bytes())?.ec_key()?;
    if key.group().curve_name() != Some(openssl::nid::Nid::X9_62_PRIME256V1) {
        return Err("token key must be P-256".into());
    }
    let scalar = Zeroizing::new(key.private_key().to_vec_padded(32)?);
    let authority = Authority::new(Config {
        upstream: args.upstream,
        admin_token: Zeroizing::new(
            std::fs::read_to_string(args.admin_token_file)?
                .trim()
                .to_string(),
        ),
        signing_key: SigningKey::from_slice(&scalar)?,
        state_dir: args.state_dir,
        provision_allow_cidr: args.provision_allow_cidr,
        trusted_proxy_cidr: args.trusted_proxy_cidr,
        provision_rate: args.provision_rate,
        max_accounts: args.max_accounts,
    })?;
    let mut delay = std::time::Duration::from_secs(1);
    loop {
        match authority.initialize().await {
            Ok(accounts) => {
                eprintln!("index backfill complete accounts={accounts}");
                break;
            }
            Err(error) => {
                eprintln!("index backfill failed: {error}; retrying");
                tokio::time::sleep(delay).await;
                delay = (delay * 2).min(std::time::Duration::from_secs(30));
            }
        }
    }
    let listener = tokio::net::TcpListener::bind(args.listen).await?;
    axum::serve(
        listener,
        authority
            .router()
            .into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;
    Ok(())
}

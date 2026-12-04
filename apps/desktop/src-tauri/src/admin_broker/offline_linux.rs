//! Read the three regular members of an offline Linux kit without extracting user paths.
use super::*;
use base64::engine::general_purpose::STANDARD;
use ed25519_dalek::{pkcs8::DecodePublicKey, Signature, VerifyingKey};
use std::io::{Seek, SeekFrom};

pub(super) const PUBLISHER: &str =
    include_str!("../../../../../scripts/linux-release/desktop-release.pub.pem");

pub(super) struct OfflineRelease {
    pub manifest: Vec<u8>,
    pub signature: Vec<u8>,
    pub bundle: fs::File,
}

fn entry<'a, R: Read>(
    entries: &mut tar::Entries<'a, R>,
    name: &str,
    max_bytes: u64,
) -> Result<tar::Entry<'a, R>, String> {
    let next = entries
        .next()
        .ok_or_else(|| format!("Missing {name}"))?
        .map_err(|e| e.to_string())?;
    if !next.header().entry_type().is_file()
        || next.path_bytes().as_ref() != name.as_bytes()
        || next.size() > max_bytes
    {
        return Err(format!("Invalid offline package member: {name}"));
    }
    Ok(next)
}

fn verified_release(
    reader: impl Read,
    arch: &str,
    key: &VerifyingKey,
) -> Result<OfflineRelease, String> {
    let mut archive = tar::Archive::new(reader);
    let mut entries = archive.entries().map_err(|e| e.to_string())?.raw(true);
    let mut manifest = Vec::new();
    entry(&mut entries, "manifest.json", 32768)?
        .read_to_end(&mut manifest)
        .map_err(|e| e.to_string())?;
    let mut encoded = String::new();
    entry(&mut entries, "manifest.sig", 256)?
        .read_to_string(&mut encoded)
        .map_err(|e| e.to_string())?;
    let signature = STANDARD.decode(encoded.trim()).map_err(|e| e.to_string())?;
    key.verify_strict(
        &manifest,
        &Signature::from_slice(&signature).map_err(|e| e.to_string())?,
    )
    .map_err(|_| "Invalid publisher signature".to_string())?;
    let info: Value = serde_json::from_slice(&manifest).map_err(|e| e.to_string())?;
    if info["schemaVersion"] != 1
        || info["product"] != "octopus-cloud-linux"
        || info["arch"] != arch
        || info["qaOnly"] != false
        || info["gitDirty"] != false
        || info["signerMode"] != "provisioned-release-key"
        || !info["scripts"]["octopus-first-admin.mjs"].is_string()
    {
        return Err("Incompatible Linux release or architecture".into());
    }
    let size = info["bundleBytes"]
        .as_u64()
        .filter(|bytes| *bytes > 0)
        .ok_or("Invalid bundle size")?;
    let mut payload = entry(&mut entries, "release.tar.gz", size)?;
    if payload.size() != size {
        return Err("Invalid payload size".into());
    }
    let mut bundle = tempfile::tempfile().map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let count = payload.read(&mut buf).map_err(|e| e.to_string())?;
        if count == 0 {
            break;
        }
        hash.update(&buf[..count]);
        bundle.write_all(&buf[..count]).map_err(|e| e.to_string())?;
    }
    drop(payload);
    if info["bundleSha256"] != hex::encode(hash.finalize()) || entries.next().is_some() {
        return Err("Invalid payload digest or unexpected offline package contents".into());
    }
    bundle.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
    Ok(OfflineRelease {
        manifest,
        signature,
        bundle,
    })
}

pub(super) fn open(path: &Path, arch: &str) -> Result<OfflineRelease, String> {
    if !path.is_file() {
        return Err("OFFLINE_LINUX_PACKAGE_INVALID: expected a regular file".into());
    }
    let file = fs::File::open(path).map_err(|e| e.to_string())?;
    let key = VerifyingKey::from_public_key_pem(PUBLISHER).map_err(|e| e.to_string())?;
    verified_release(file, arch, &key).map_err(|e| format!("OFFLINE_LINUX_PACKAGE_INVALID: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    fn kit(signer: &SigningKey, payload: &[u8], extra: bool) -> Vec<u8> {
        let manifest = serde_json::to_vec(&json!({
            "schemaVersion": 1, "product": "octopus-cloud-linux", "arch": "x64",
            "qaOnly": false, "gitDirty": false, "signerMode": "provisioned-release-key",
            "scripts": {"octopus-first-admin.mjs": "test"}, "bundleBytes": 4,
            "bundleSha256": hex::encode(Sha256::digest(b"data"))
        }))
        .unwrap();
        let signature = STANDARD.encode(signer.sign(&manifest).to_bytes());
        let mut archive = tar::Builder::new(Vec::new());
        let mut add = |name: &str, bytes: &[u8]| {
            let mut header = tar::Header::new_ustar();
            header.set_size(bytes.len() as u64);
            archive.append_data(&mut header, name, bytes).unwrap();
        };
        add("manifest.json", &manifest);
        add("manifest.sig", signature.as_bytes());
        add("release.tar.gz", payload);
        if extra {
            add("unexpected", b"extra");
        }
        archive.into_inner().unwrap()
    }

    #[test]
    fn sends_the_verified_bytes_from_the_start_of_the_file() {
        let signer = SigningKey::from_bytes(&[1; 32]);
        let data = kit(&signer, b"data", false);
        let mut result = verified_release(&data[..], "x64", &signer.verifying_key()).unwrap();
        let mut bytes = Vec::new();
        result.bundle.read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, b"data");
    }

    #[test]
    fn rejects_foreign_signers_architecture_changes_modified_payloads_and_extra_members() {
        let signer = SigningKey::from_bytes(&[1; 32]);
        let other = SigningKey::from_bytes(&[2; 32]);
        let data = kit(&signer, b"data", false);
        assert!(verified_release(&data[..], "x64", &other.verifying_key()).is_err());
        assert!(verified_release(&data[..], "arm64", &signer.verifying_key()).is_err());
        for (payload, extra) in [
            (&b"edit"[..], false),
            (&b"data"[..], true),
            (&b"truncated"[..], false),
        ] {
            let bad = kit(&signer, payload, extra);
            assert!(verified_release(&bad[..], "x64", &signer.verifying_key()).is_err());
        }
    }
}

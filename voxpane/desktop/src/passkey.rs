use crate::{approvals::Sign, vault::PasskeyProvider};
use anyhow::{ensure, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use windows_sys::{core::w, Win32::Networking::WindowsWebServices::*};
use zeroize::{Zeroize, Zeroizing};

pub struct Windows(pub isize);
const RP: *const u16 = w!("voxpane.farsight-cda.de");
const NAME: *const u16 = w!("Voxpane");
const UNSUPPORTED: &str =
    "This provider did not return a PRF secret. Choose another passkey provider.";

fn client(kind: &str, data: &mut Vec<u8>) -> Result<WEBAUTHN_CLIENT_DATA> {
    ensure!(
        unsafe { WebAuthNGetApiVersionNumber() } >= 6,
        "Update Windows to use passkey protection"
    );
    *data = serde_json::to_vec(&serde_json::json!({
        "type":kind, "origin":"https://voxpane.farsight-cda.de",
        "challenge":URL_SAFE_NO_PAD.encode(uuid::Uuid::new_v4().as_bytes())
    }))?;
    Ok(WEBAUTHN_CLIENT_DATA {
        dwVersion: 1,
        cbClientDataJSON: data.len() as _,
        pbClientDataJSON: data.as_mut_ptr(),
        pwszHashAlgId: WEBAUTHN_HASH_ALGORITHM_SHA_256,
    })
}

impl Windows {
    /// Asks a security key for a signature that Gatepane checks. Windows shows its own dialog.
    pub fn sign(&self, wanted: &Sign) -> Result<serde_json::Value> {
        let mut data = serde_json::to_vec(&serde_json::json!({
            "type":"webauthn.get", "challenge":wanted.challenge, "origin":wanted.origin, "crossOrigin":false
        }))?;
        let client = WEBAUTHN_CLIENT_DATA {
            dwVersion: 1,
            cbClientDataJSON: data.len() as _,
            pbClientDataJSON: data.as_mut_ptr(),
            pwszHashAlgId: WEBAUTHN_HASH_ALGORITHM_SHA_256,
        };
        let rp: Vec<u16> = wanted.rp_id.encode_utf16().chain([0]).collect();
        let keys = wanted.keys.iter().map(|id| URL_SAFE_NO_PAD.decode(id));
        let mut keys = keys.collect::<Result<Vec<_>, _>>()?;
        let mut known: Vec<_> = keys
            .iter_mut()
            .map(|id| WEBAUTHN_CREDENTIAL {
                dwVersion: 1,
                cbId: id.len() as _,
                pbId: id.as_mut_ptr(),
                pwszCredentialType: WEBAUTHN_CREDENTIAL_TYPE_PUBLIC_KEY,
            })
            .collect();
        let opts = WEBAUTHN_AUTHENTICATOR_GET_ASSERTION_OPTIONS {
            dwVersion: 4,
            dwTimeoutMilliseconds: 120_000,
            CredentialList: WEBAUTHN_CREDENTIALS {
                cCredentials: known.len() as _,
                pCredentials: known.as_mut_ptr(),
            },
            dwAuthenticatorAttachment: WEBAUTHN_AUTHENTICATOR_ATTACHMENT_CROSS_PLATFORM,
            dwUserVerificationRequirement: if wanted.pin {
                WEBAUTHN_USER_VERIFICATION_REQUIREMENT_REQUIRED
            } else {
                WEBAUTHN_USER_VERIFICATION_REQUIREMENT_DISCOURAGED
            },
            ..Default::default()
        };
        let mut out = std::ptr::null_mut();
        // All input buffers live until the synchronous API returns. The results are copied before they are freed.
        unsafe {
            let hr = WebAuthNAuthenticatorGetAssertion(
                self.0 as _,
                rp.as_ptr(),
                &client,
                &opts,
                &mut out,
            );
            ensure!(
                hr >= 0 && !out.is_null(),
                "Security key cancelled or unavailable ({hr:#x})"
            );
            let copy = |data: *const u8, size: u32| {
                if data.is_null() {
                    String::new()
                } else {
                    URL_SAFE_NO_PAD.encode(std::slice::from_raw_parts(data, size as usize))
                }
            };
            let a = &*out;
            let result = serde_json::json!({
                "id":copy(a.Credential.pbId, a.Credential.cbId),
                "client_data":URL_SAFE_NO_PAD.encode(&data),
                "auth_data":copy(a.pbAuthenticatorData, a.cbAuthenticatorData),
                "signature":copy(a.pbSignature, a.cbSignature),
            });
            WebAuthNFreeAssertion(out);
            Ok(result)
        }
    }
}

impl PasskeyProvider for Windows {
    fn create(&self) -> Result<Vec<u8>> {
        let mut bytes = Vec::new();
        let client = client("webauthn.create", &mut bytes)?;
        let rp = WEBAUTHN_RP_ENTITY_INFORMATION {
            dwVersion: 1,
            pwszId: RP,
            pwszName: NAME,
            ..Default::default()
        };
        let mut user_id = *uuid::Uuid::new_v4().as_bytes();
        let user = WEBAUTHN_USER_ENTITY_INFORMATION {
            dwVersion: 1,
            cbId: 16,
            pbId: user_id.as_mut_ptr(),
            pwszName: NAME,
            pwszDisplayName: NAME,
            ..Default::default()
        };
        let mut algorithm = WEBAUTHN_COSE_CREDENTIAL_PARAMETER {
            dwVersion: 1,
            pwszCredentialType: WEBAUTHN_CREDENTIAL_TYPE_PUBLIC_KEY,
            lAlg: WEBAUTHN_COSE_ALGORITHM_ECDSA_P256_WITH_SHA256,
        };
        let params = WEBAUTHN_COSE_CREDENTIAL_PARAMETERS {
            cCredentialParameters: 1,
            pCredentialParameters: &mut algorithm,
        };
        let mut enabled = 1i32;
        let mut extension = WEBAUTHN_EXTENSION {
            pwszExtensionIdentifier: WEBAUTHN_EXTENSIONS_IDENTIFIER_HMAC_SECRET,
            cbExtension: 4,
            pvExtension: std::ptr::addr_of_mut!(enabled).cast(),
        };
        let opts = WEBAUTHN_AUTHENTICATOR_MAKE_CREDENTIAL_OPTIONS {
            dwVersion: 6,
            bEnablePrf: 1,
            bPreferResidentKey: 1,
            Extensions: WEBAUTHN_EXTENSIONS {
                cExtensions: 1,
                pExtensions: &mut extension,
            },
            dwUserVerificationRequirement: WEBAUTHN_USER_VERIFICATION_REQUIREMENT_REQUIRED,
            ..Default::default()
        };
        let mut out = std::ptr::null_mut();
        // All input buffers live until the synchronous API returns. Copy the
        // credential ID before freeing the Windows-owned attestation.
        unsafe {
            let hr = WebAuthNAuthenticatorMakeCredential(
                self.0 as _,
                &rp,
                &user,
                &params,
                &client,
                &opts,
                &mut out,
            );
            ensure!(
                hr >= 0 && !out.is_null(),
                "Passkey creation cancelled or failed ({hr:#x})"
            );
            let id = if !(*out).pbCredentialId.is_null()
                && (1..=1024).contains(&(*out).cbCredentialId)
            {
                std::slice::from_raw_parts((*out).pbCredentialId, (*out).cbCredentialId as usize)
                    .to_vec()
            } else {
                vec![]
            };
            WebAuthNFreeCredentialAttestation(out);
            ensure!(!id.is_empty(), "Missing passkey ID");
            Ok(id)
        }
    }

    fn derive(&self, id: &[u8], salt: &[u8; 32]) -> Result<Zeroizing<[u8; 32]>> {
        let mut bytes = Vec::new();
        let client = client("webauthn.get", &mut bytes)?;
        let mut id = id.to_vec();
        let mut credential = WEBAUTHN_CREDENTIAL {
            dwVersion: 1,
            cbId: id.len() as _,
            pbId: id.as_mut_ptr(),
            pwszCredentialType: WEBAUTHN_CREDENTIAL_TYPE_PUBLIC_KEY,
        };
        let mut input = *salt;
        let mut value = WEBAUTHN_HMAC_SECRET_SALT {
            cbFirst: 32,
            pbFirst: input.as_mut_ptr(),
            ..Default::default()
        };
        let mut salts = WEBAUTHN_HMAC_SECRET_SALT_VALUES {
            pGlobalHmacSalt: &mut value,
            ..Default::default()
        };
        let opts = WEBAUTHN_AUTHENTICATOR_GET_ASSERTION_OPTIONS {
            dwVersion: 6,
            pHmacSecretSaltValues: &mut salts,
            CredentialList: WEBAUTHN_CREDENTIALS {
                cCredentials: 1,
                pCredentials: &mut credential,
            },
            dwUserVerificationRequirement: WEBAUTHN_USER_VERIFICATION_REQUIREMENT_REQUIRED,
            ..Default::default()
        };
        let mut out = std::ptr::null_mut();
        // The PRF field is available starting with assertion version 3.
        unsafe {
            let hr = WebAuthNAuthenticatorGetAssertion(self.0 as _, RP, &client, &opts, &mut out);
            ensure!(
                hr >= 0 && !out.is_null(),
                "Passkey cancelled or unavailable ({hr:#x})"
            );
            let result = (|| {
                ensure!(
                    (*out).dwVersion >= 3 && !(*out).pHmacSecret.is_null(),
                    "{UNSUPPORTED}"
                );
                let secret = &*(*out).pHmacSecret;
                ensure!(
                    secret.cbFirst == 32 && !secret.pbFirst.is_null(),
                    "{UNSUPPORTED}"
                );
                let data = std::slice::from_raw_parts_mut(secret.pbFirst, 32);
                let mut key = Zeroizing::new([0; 32]);
                key.copy_from_slice(data);
                data.zeroize();
                Ok(key)
            })();
            WebAuthNFreeAssertion(out);
            result
        }
    }
}

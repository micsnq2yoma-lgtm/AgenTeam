# AgenTeam Windows Release Pipeline

## Fast Release Flow (Cloud Signing + Direct R2 Multipart Upload)

`.github/workflows/release.yml` supports two safe modes:

1. **Candidate build (default, `publish_r2 = false`)**:
   - Triggered by `workflow_dispatch` with default `publish_r2: false`.
   - Builds the Windows NSIS installer (`zlib` compression, Cargo `[profile.release]` `lto = "thin"`, `codegen-units = 16`, `strip = true`, `Swatinem/rust-cache@v2` with `cache-on-failure: true`, caching both `src-tauri` and `src-tauri/document-worker`).
   - Runs install smoke test and upgrade verification (`upgrade` job).
   - Never mutates Cloudflare R2 production objects.

2. **One-click production publish (`v*` tag push, or `workflow_dispatch` with `publish_r2 = true`)**:
   - Waits for both `windows` and `upgrade` jobs to pass.
   - Runs `publish_r2` on `ubuntu-latest` inside the protected `agenteam-signing` environment:
     1. Verifies candidate `SHA256SUMS`.
     2. Signs the exact NSIS `.exe` via `@tauri-apps/cli signer sign` using `TAURI_SIGNING_PRIVATE_KEY` (+ optional `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`).
     3. Runs `node scripts/agenteam-release.mjs candidate` to perform independent Primary + Global Ed25519 verification against `src-tauri/tauri.conf.json` pubkey and generate `latest.json` + final `SHA256SUMS`.
     4. Runs `node scripts/publish-r2-release.mjs candidate` using the standard S3-compatible Multipart Upload API (32 MiB parts, 4x concurrency, automatic abort on error — supports >300 MiB installers natively without temporary Workers):
        - Uploads `releases/v<ver>/AgenTeam_<ver>_x64-setup.exe` (`Cache-Control: public, max-age=31536000, immutable`).
        - Uploads `releases/v<ver>/AgenTeam_<ver>_x64-setup.exe.sig`, `releases/v<ver>/SHA256SUMS`, and `releases/v<ver>/latest.json` (immutable).
        - Runs `HEAD https://download.agenteamhub.com/releases/v<ver>/AgenTeam_<ver>_x64-setup.exe` to confirm `HTTP 200` and exact byte length.
        - Only after `HEAD` succeeds, updates `releases/latest.json` (`Cache-Control: no-cache, max-age=0`).
        - Runs `GET https://download.agenteamhub.com/releases/latest.json` to confirm the live version, URL, and signature match.
     5. On `v*` tag pushes only, after the R2 flip succeeds, creates or updates the GitHub Release with metadata only (`latest.json`, `.sig`, `SHA256SUMS`; never the `.exe`). This bridge opens no 404 window and is idempotent on re-run.

## Required GitHub Secrets & Variables (`agenteam-signing` Environment)

Configure these secrets in GitHub Settings → Environments → `agenteam-signing` (never commit real values):

| Name | Type | Required | Description |
|---|---|---|---|
| `TAURI_SIGNING_PRIVATE_KEY` | Secret | Yes | Tauri updater minisign private key content (matches `src-tauri/tauri.conf.json` `plugins.updater.pubkey`). |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Secret | Optional | Passphrase for `TAURI_SIGNING_PRIVATE_KEY` (leave unset if the key has no passphrase). |
| `R2_ACCOUNT_ID` | Secret | Yes | Cloudflare Account ID for the S3 endpoint `https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com`. |
| `R2_ACCESS_KEY_ID` | Secret | Yes | Cloudflare R2 S3 API Token Access Key ID (scoped to the downloads bucket). |
| `R2_SECRET_ACCESS_KEY` | Secret | Yes | Cloudflare R2 S3 API Token Secret Access Key. |
| `R2_BUCKET` | Variable / Secret | Optional | Target R2 bucket name; defaults to `agenteam-downloads` when omitted. |

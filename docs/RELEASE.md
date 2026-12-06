# Hướng dẫn Build, Code Signing, Notarization & Phát hành PrismReview (macOS)

Tài liệu này hướng dẫn từng bước để cấu hình **Apple Developer ID Application**, **Apple Notarization**, **Tauri Auto-Updater**, và phát hành phiên bản mới (`.dmg` cho cả Apple Silicon `arm64` và Intel `x64`) tự động qua GitHub Actions hoặc build trực tiếp trên máy Mac.

---

## 1. Kiến trúc đóng gói độc lập (Self-Contained Bundle)

`PrismReview.app` không yêu cầu máy người dùng cài sẵn Node.js hay pnpm:

- `scripts/stage-engine-bundle.mjs` biên dịch `@prism/shared`, `@prism/engine`, `@prism/fixtures`, triển khai production `node_modules` không chứa symlink (giữ đúng native addon `@ast-grep/napi-darwin-*`), và tải kèm binary **Node.js v22.14.0 LTS** chính thức có kiểm tra SHA-256 vào `apps/desktop/src-tauri/resources/engine/`.
- Khi đóng gói, toàn bộ thư mục này được nhúng vào `PrismReview.app/Contents/Resources/engine/`.
- Khi chạy thực tế, Tauri sinh `PRISM_ENGINE_TOKEN` ngẫu nhiên 256-bit cho từng phiên, khởi chạy `Contents/Resources/engine/bin/node`, ghi log xoay vòng tại `~/Library/Logs/PrismReview/engine.log`, và lưu Demo Repo ra `~/.prismreview/demo-angular-repo` (không bao giờ ghi đè vào bên trong `.app` đã ký số).

---

## 2. Chuẩn bị Apple Developer Certificate & Notarization (chỉ làm 1 lần)

Yêu cầu tài khoản **Apple Developer Program** (paid $99/năm).

### Bước 2.1 — Tạo chứng chỉ `Developer ID Application`
1. Mở [Apple Developer Certificates](https://developer.apple.com/account/resources/certificates/list) → bấm **+** → chọn **Developer ID Application** (G2 Sub-CA).
2. Trên máy Mac, mở **Keychain Access** → menu `Keychain Access → Certificate Assistant → Request a Certificate From a Certificate Authority…` → lưu file `.certSigningRequest` về đĩa.
3. Upload file CSR lên Apple Developer Portal, tải file `.cer` về và nhấp đúp để cài vào Keychain (`login`).
4. Kiểm tra trong Terminal:
   ```bash
   security find-identity -v -p codesigning
   ```
   Bạn sẽ thấy dòng dạng:
   ```text
   "Developer ID Application: Quang Tung Nguyen (YOUR_TEAM_ID)"
   ```
5. Trong **Keychain Access**, chọn chứng chỉ `Developer ID Application` (cùng khóa private bên dưới) → chuột phải → **Export 2 items…** → định dạng `.p12`, đặt mật khẩu mạnh (`APPLE_CERTIFICATE_PASSWORD`).
6. Mã hóa `.p12` thành chuỗi Base64 để đưa lên GitHub Secrets:
   ```bash
   base64 -i DeveloperIDApplication.p12 | pbcopy
   ```

### Bước 2.2 — Tạo App Store Connect API Key cho Notarization (khuyến nghị)
1. Mở [App Store Connect → Users and Access → Integrations → App Store Connect API](https://appstoreconnect.apple.com/access/integrations/api).
2. Tạo key mới với quyền **Developer** (hoặc **App Manager**), đặt tên ví dụ `PrismReview Notarization`.
3. Lưu lại 3 thông số:
   - **Issuer ID** → `APPLE_API_ISSUER`
   - **Key ID** → `APPLE_API_KEY`
   - Nội dung file `.p8` tải về (hoặc raw PEM) → `APPLE_API_PRIVATE_KEY`

*(Phương án dự phòng: nếu chưa dùng API Key, Tauri cũng hỗ trợ `APPLE_ID`, `APPLE_PASSWORD` (App-Specific Password) và `APPLE_TEAM_ID`.)*

### Bước 2.3 — Tạo cặp khóa ký Auto-Update (Tauri Updater)
Chạy lệnh sau trên máy Mac để sinh cặp khóa Ed25519 (lưu giữ file private key cẩn thận, **tuyệt đối không commit vào git**):

```bash
pnpm --filter @prism/desktop tauri signer generate -w ~/.tauri/prismreview.key
```

Lệnh sẽ in ra:
- **Public Key** (chuỗi base64 bắt đầu bằng `dW50cnVzdGVk...`) → lưu vào secret `TAURI_UPDATER_PUBKEY` (hoặc điền vào `apps/desktop/src-tauri/tauri.conf.json` tại `plugins.updater.pubkey`).
- **Private Key** (nội dung file `~/.tauri/prismreview.key`) → lưu vào secret `TAURI_SIGNING_PRIVATE_KEY`.
- **Password** bạn đã nhập khi tạo khóa → lưu vào secret `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`.

---

## 3. Cấu hình GitHub Actions Secrets

Vào repository GitHub → **Settings → Secrets and variables → Actions → New repository secret**, thêm các secret sau:

| Secret Name | Bắt buộc? | Mô tả |
| --- | --- | --- |
| `APPLE_CERTIFICATE` | Có (để ký & Notarize) | Nội dung Base64 của file `Developer ID Application` `.p12` |
| `APPLE_CERTIFICATE_PASSWORD` | Có (nếu có `.p12`) | Mật khẩu mở khóa file `.p12` |
| `APPLE_SIGNING_IDENTITY` | Có (nếu có `.p12`) | Tên đầy đủ identity, vd: `Developer ID Application: Quang Tung Nguyen (TEAMID)` |
| `APPLE_API_ISSUER` | Khuyến nghị | Issuer ID từ App Store Connect API |
| `APPLE_API_KEY` | Khuyến nghị | Key ID từ App Store Connect API |
| `APPLE_API_PRIVATE_KEY` | Khuyến nghị | Nội dung file `.p8` từ App Store Connect API |
| `TAURI_SIGNING_PRIVATE_KEY` | Khuyến nghị | Nội dung `~/.tauri/prismreview.key` để ký bản Auto-Update |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Khuyến nghị | Mật khẩu khóa Auto-Update (để trống nếu không đặt) |
| `TAURI_UPDATER_PUBKEY` | Khuyến nghị | Public Key tương ứng để nhúng vào app kiểm chứng `latest.json` |

### Thiết lập nhanh toàn bộ 9 secret bằng 1 lệnh (`scripts/setup-release-secrets.sh`)

Sau khi upload file CSR tại `~/.prism-release/PrismReview-DeveloperID.certSigningRequest` để tải `developerID_application.cer`, tải `AuthKey_XXXX.p8` từ App Store Connect, và đăng nhập `gh` bằng tài khoản sở hữu repo (`nguyentung164`):

```bash
bash scripts/setup-release-secrets.sh \
  --cer ~/Downloads/developerID_application.cer \
  --p8 ~/Downloads/AuthKey_XXXXXXXXXX.p8 \
  --key-id XXXXXXXXXX \
  --issuer-id 00000000-0000-0000-0000-000000000000
```

Script sẽ tự động ghép `.cer` + private key thành `.p12`, cài vào Keychain local để hỗ trợ ký ngay trên máy Mac, trích xuất chính xác `APPLE_SIGNING_IDENTITY`, và đẩy cả 9 secret lên GitHub Actions mà không in bất kỳ khóa bí mật nào ra màn hình.

---

## 4. Quy trình cắt bản phát hành mới (Release Workflow)

1. Cập nhật số phiên bản đồng bộ ở 3 nơi:
   - `package.json` (`"version"`)
   - `apps/desktop/package.json` (`"version"`)
   - `apps/desktop/src-tauri/tauri.conf.json` (`"version"`) & `apps/desktop/src-tauri/Cargo.toml`
2. Cập nhật ghi chú phát hành trong `CHANGELOG.md`.
3. Commit thay đổi lên `main`, đảm bảo workflow **CI** xanh hoàn toàn.
4. Tạo và đẩy tag phiên bản:
   ```bash
   git tag v0.1.0
   git push origin v0.1.0
   ```
5. Workflow `.github/workflows/release.yml` sẽ tự động chạy song song trên cả **3 hệ điều hành (4 target)**:
   - `macos-15` → `PrismReview_<ver>_aarch64.dmg` (Apple Silicon — ký Apple Developer ID & Notarized)
   - `macos-15-intel` → `PrismReview_<ver>_x64.dmg` (macOS Intel — ký Apple Developer ID & Notarized)
   - `windows-latest` → `PrismReview_<ver>_x64-setup.exe` (NSIS) & `PrismReview_<ver>_x64_en-US.msi` (Windows x64)
   - `ubuntu-22.04` → `PrismReview_<ver>_amd64.AppImage` & `PrismReview_<ver>_amd64.deb` (Linux x64)
   - Chạy kiểm thử "máy trắng" (`scripts/verify-standalone-bundle.mjs`) trên từng nền tảng.
   - Tạo **1 Draft GitHub Release duy nhất** chứa đủ toàn bộ bộ cài và 1 file `latest.json` Auto-Update đa nền tảng.
6. Kiểm tra lại Draft Release trên GitHub → bấm **Publish release**.

> **Lưu ý về Code Signing trên Windows (tùy chọn):** Bộ cài Windows hiện hoạt động đầy đủ và đã ký gói Auto-Update bằng khóa Ed25519 Tauri. Để tắt hoàn toàn cảnh báo Windows SmartScreen khi tải từ Internet, bạn có thể bổ sung **Microsoft Azure Trusted Signing** (~$9.99/tháng) vào `bundle.windows.signCommand` của `tauri.conf.json`. Trên Linux (`.AppImage`/`.deb`) không yêu cầu chứng chỉ ký số trả phí.

---

## 5. Build & Kiểm chứng `.dmg` trực tiếp trên máy Mac (Local)

```bash
# 1. Kiểm tra kiểu, build workspace, unit tests và E2E UI smoke test
pnpm typecheck && pnpm build && pnpm test && pnpm test:e2e

# 2. Đóng gói Engine + Node 22 LTS, ký binary nhúng (nếu có APPLE_SIGNING_IDENTITY) & build .app + .dmg
# (Nếu muốn ký số local, export thêm APPLE_SIGNING_IDENTITY trước khi chạy;
#  dùng thêm CI=true phía trước nếu chạy trên terminal không cấp quyền AppleScript Finder)
CI=true pnpm build:dmg

# 3. Kiểm chứng độc lập "máy trắng" (stripped PATH, token auth, full Demo PR AST scan)
pnpm verify:bundle
```

Kết quả build nằm tại:
- `apps/desktop/src-tauri/target/release/bundle/macos/PrismReview.app`
- `apps/desktop/src-tauri/target/release/bundle/dmg/PrismReview_0.1.0_aarch64.dmg`

Nếu bạn có `Developer ID Application` trong Keychain local và muốn kiểm tra Gatekeeper sau khi ký & notarize:
```bash
codesign --verify --deep --strict --verbose=2 apps/desktop/src-tauri/target/release/bundle/macos/PrismReview.app
spctl --assess --type execute --verbose=4 apps/desktop/src-tauri/target/release/bundle/macos/PrismReview.app
```

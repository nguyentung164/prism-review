# Hướng dẫn PrismReview Companion cho iOS, iPadOS & Android

**PrismReview Companion** cho phép bạn xem **Trình chiếu PR 60s**, **Sơ đồ Kiến trúc & Blast Radius**, **Triage lỗi (Accept / Dismiss / Báo giả)** và **Xuất Draft Review lên GitHub PR** ngay trên **iPhone, iPad và Android** — trong khi toàn bộ source code Git, AST Engine và AI CLI vẫn nằm an toàn 100% trên máy Mac/Windows/Linux của bạn.

---

## Cách 1 — Dùng ngay trong 10 giây bằng PWA (Không cần cài app / không cần App Store)

1. Mở **PrismReview Desktop** trên macOS / Windows / Linux.
2. Bấm nút **Cài đặt** trên TitleBar → chọn **Ghép đôi Mobile (iOS / Android) · QR**.
3. Bấm **Bật & Tạo mã QR** *(khuyên giữ mặc định chế độ **Chỉ Triage & Xuất PR**, khóa HTTP 403 mọi thao tác ghi file local & mở IDE)*.
4. Mở **Camera** trên iPhone / iPad / Android và quét mã QR:
   - Nếu cùng mạng Wi-Fi → kết nối tức thì qua IP LAN.
   - Nếu đang ra ngoài / họp → cài [Tailscale](https://tailscale.com) miễn phí trên cả máy tính và điện thoại, PrismReview tự nhận diện và ưu tiên địa chỉ Tailscale mã hóa E2E.
5. Trên Safari (iOS/iPadOS) hoặc Chrome (Android), bấm **Chia sẻ → Thêm vào Màn hình chính** để chạy toàn màn hình như ứng dụng native.

### Cơ chế bảo mật Remote Companion
- **Mặc định TẮT** — Desktop chỉ mở cổng `127.0.0.1:47891` khi bạn chưa bật Companion.
- Mã QR / PIN 6 số **chỉ dùng 1 lần**, tự hết hạn sau 5 phút và tự hủy nếu nhập sai quá 5 lần.
- Mỗi thiết bị sau khi ghép đôi nhận **token riêng 256-bit** (`X-Prism-Companion-Token`); trên máy chủ Desktop chỉ lưu bản băm SHA-256 (`chmod 600`) và bạn có thể bấm **Thu hồi** bất kỳ lúc nào.
- Mọi endpoint quản trị Companion (`/api/companion/status`, `enable`, `disable`, `devices`) chỉ nhận lệnh từ `localhost` trên Desktop.

---

## Cách 2 — App Native Android (`.apk`)

### Tải sẵn từ GitHub Actions / GitHub Releases
Workflow [`.github/workflows/mobile.yml`](../.github/workflows/mobile.yml) tự động build file **`PrismReviewCompanion-arm64.apk`** trên `ubuntu-22.04` mỗi khi có thay đổi ở `apps/companion` hoặc khi đẩy tag `v*`.

### Build trực tiếp trên máy cá nhân (đã có Android SDK + JDK 17+)
```bash
pnpm --filter @prism/companion build
pnpm --filter @prism/companion tauri:android:init
pnpm --filter @prism/companion tauri:android:build
```

### Ký số Google Play (tùy chọn)
Thêm 4 secret sau vào GitHub Repository Secrets để `mobile.yml` tự động ký APK/AAB phát hành:
- `ANDROID_KEYSTORE_BASE64`: file `.jks` / `.keystore` mã hóa Base64
- `ANDROID_KEYSTORE_PASSWORD`
- `ANDROID_KEY_ALIAS`
- `ANDROID_KEY_PASSWORD`

---

## Cách 3 — App Native iOS & iPadOS qua TestFlight / App Store

`apps/companion/src-tauri/tauri.conf.json` đã được cấu hình sẵn:
- Bundle ID: `dev.prismreview.companion`
- Apple Developer Team ID: `R5XT4GDU2W`
- Hỗ trợ iOS 15.0+ & iPadOS 15.0+
- Quyền Camera (quét QR), Local Network & ATS cho mạng nội bộ trong `apps/companion/src-tauri/Info.ios.plist`.

### Chạy thử ngay trên iOS Simulator / iPhone cắm cáp bằng Xcode
```bash
pnpm --filter @prism/companion build
pnpm --filter @prism/companion tauri:ios:init
pnpm --filter @prism/companion tauri:ios:dev
```

### Tự động đẩy lên Apple TestFlight từ GitHub Actions (`mobile.yml`)
Bạn đã nạp sẵn `APPLE_API_KEY`, `APPLE_API_ISSUER` và `APPLE_API_PRIVATE_KEY` cho macOS Notarization — chỉ cần làm thêm 1 lần cho iOS:
1. Tạo App ID **`dev.prismreview.companion`** trên [Apple Developer Identifiers](https://developer.apple.com/account/resources/identifiers/list) và tạo ứng dụng mới tương ứng trên [App Store Connect](https://appstoreconnect.apple.com/apps).
2. Tạo chứng chỉ **Apple Distribution** (export `.p12` → base64) và **App Store Distribution Provisioning Profile** cho `dev.prismreview.companion` (file `.mobileprovision` → base64).
3. Thêm 3 secret vào GitHub Repository Secrets:
   - `APPLE_IOS_CERTIFICATE`
   - `APPLE_IOS_CERTIFICATE_PASSWORD`
   - `APPLE_IOS_PROVISIONING_PROFILE`
4. Chạy workflow **Mobile Companion** với tùy chọn `upload_testflight = true` (hoặc đẩy tag `v*`) — GitHub Actions sẽ tự build `.ipa` và đẩy thẳng lên **TestFlight** cho iPhone & iPad!

# Benchmark Rule Compiler

Ngày 21/12/2026. Mỗi lượt dùng một yêu cầu batch qua CLI thật, trong thư mục tạm trống. Hai CLI chạy đồng thời. Đầu vào gồm 12 chỉ dẫn tiếng Việt và tiếng Anh. Bộ 36 mẫu vi phạm và 48 mẫu hợp lệ được giữ ở phía engine và chấm bằng Dry Run sau khi biên dịch. Không dùng fallback heuristic khi thiếu kết quả batch.

| CLI | Lượt | Rule tĩnh | TP | TN | FP | FN | Thời gian |
|---|---|---:|---:|---:|---:|---:|---:|
| Codex | [1](codex-1.json) | 12/12 | 36 | 48 | 0 | 0 | 34,595 s |
| Codex | [2](codex-2.json) | 12/12 | 36 | 48 | 0 | 0 | 34,356 s |
| Claude | [1](claude-1.json) | 12/12 | 36 | 48 | 0 | 0 | 25,003 s |
| Claude | [2](claude-2.json) | 12/12 | 36 | 48 | 0 | 0 | 25,656 s |

Claude báo model `claude-haiku-5-5`. Codex trả nhãn `codex-default`, chưa xác định được phiên bản model. Ở lượt 2, engine đo thêm việc kiểm tra trên các mẫu do compiler tạo. Cả hai đạt 12/12. Trạng thái này không tự động bật rule.

Trước khi mở rộng bộ đo, cả hai CLI chỉ sinh rule tĩnh cho 3/4 chỉ dẫn. Rule Angular effect bị bỏ qua. Sau đó đã thêm hướng dẫn về khả năng xử lý effect của engine vào prompt. Vì vậy đây là bộ kiểm tra hồi quy có một phần đã dùng để điều chỉnh prompt. Hai lượt lặp lại cùng 84 mẫu, không phải 168 mẫu riêng biệt. Tất cả rule tĩnh ở hai lượt mở rộng dùng ast-grep.

Kết quả đo khả năng phối hợp giữa AI, bước chuẩn hóa của compiler và matcher trên đoạn code tổng hợp. Không đo độ chính xác trên PR thực, chất lượng rule ngữ nghĩa ai-scoped, lựa chọn glob trên cây thư mục thực hay tính đúng nghiệp vụ của bản sửa. Thời gian gồm cả việc khởi động CLI và chấm mẫu.

Chạy lại từ thư mục gốc với `pnpm bench:rules codex-cli` hoặc `pnpm bench:rules claude-cli`. Các lệnh dùng hạn mức AI. Chạy `pnpm bench:rules` để kiểm tra riêng bộ suy luận cục bộ.

import React from 'react';
import { BookOpen, HelpCircle, Keyboard, X } from 'lucide-react';

interface ShortcutsHelpModalProps {
  open: boolean;
  onClose: () => void;
}

const SHORTCUTS: Array<{ keys: string[]; label: string }> = [
  { keys: ['j', 'k'], label: 'Chuyển nhanh sang Nhóm (Unit) tiếp theo / trước đó' },
  { keys: ['n', 'p'], label: 'Nhảy tới lỗi tiếp theo / trước đó (tự chuyển file/nhóm)' },
  { keys: ['a', 'd'], label: 'Chấp nhận / Bỏ qua thẻ lỗi đang chọn (có Hoàn tác 5s)' },
  { keys: ['v'], label: 'Đánh dấu hoặc bỏ đánh dấu “Đã xem” cho nhóm hiện tại' },
  { keys: ['c'], label: 'Ẩn / Hiện nhanh toàn bộ thẻ lỗi để đọc code thuần' },
  { keys: ['G'], label: 'Mở Sơ đồ Kiến trúc & Blast Radius' },
  {
    keys: ['T'],
    label: 'Mở Trung tâm Xác minh Runtime (TestSprite E2E, Autify, Visual Diff & MCP)'
  },
  { keys: ['O'], label: 'Mở lỗi / file hiện tại trong Editor (Cursor / VS Code / Zed)' },
  { keys: ['[', ']'], label: 'Thu gọn / Mở rộng danh sách bên trái & Inspector bên phải' },
  { keys: ['Z'], label: 'Bật / tắt Chế độ tập trung Zen (đọc diff toàn màn hình)' },
  { keys: ['1', '–', '5'], label: 'Chuyển nhanh 5 tab lọc (Tất cả → AI & Thủ công)' },
  { keys: ['⌘', 'K'], label: 'Mở bảng lệnh nhanh & nhảy tới bất kỳ Unit nào' },
  { keys: ['⌘', '⇧', 'F'], label: 'Tìm kiếm trực tiếp nội dung code trong toàn bộ Diff PR' },
  { keys: ['?'], label: 'Mở bảng phím tắt & giải thích thuật ngữ này' }
];

const GLOSSARY: Array<{ term: string; explanation: string }> = [
  {
    term: 'Nhóm / Triplet',
    explanation:
      'Gom tự động các file liên quan của cùng 1 component Angular (.ts, .html, .scss, .spec) thành 1 đơn vị review duy nhất.'
  },
  {
    term: 'Lỗi cứng (AST 100%)',
    explanation:
      'Lỗi phát hiện bằng trình phân tích cú pháp tĩnh TypeScript/Angular (như thiếu takeUntilDestroyed, lồng subscribe) — chính xác 100%, không phỏng đoán.'
  },
  {
    term: 'Trùng lặp (Repo DNA)',
    explanation:
      'Đối chiếu constant, enum, interface, helper mới tạo trong PR với toàn bộ tài sản dùng chung đã có sẵn trong repository để chống đẻ thừa.'
  },
  {
    term: 'Lệch chuẩn (Drift)',
    explanation:
      'Phát hiện code trong PR trộn lẫn nhiều phong cách (ví dụ vừa dùng inject() vừa dùng constructor, hoặc trộn *ngIf với @if) so với chuẩn dự án.'
  },
  {
    term: 'Ảnh hưởng ngoài PR (Blast Radius)',
    explanation:
      'Tìm tất cả file nằm ngoài PR nhưng đang import hoặc gọi trực tiếp symbol vừa bị sửa, giúp bạn nhìn thấy rủi ro vỡ tính năng liên đới.'
  },
  {
    term: 'Soi AI từng Unit',
    explanation:
      'Cho phép bấm chạy Claude/Codex CLI chuyên sâu chỉ riêng trên 1 component rủi ro cao mà không cần quét AI toàn bộ 300 file.'
  }
];

export const ShortcutsHelpModal: React.FC<ShortcutsHelpModalProps> = ({ open, onClose }) => {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="prism-modal animate-fade-slide-up flex max-h-[86vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between bg-[var(--bg-elevated)]/65 px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-violet-500/15 text-violet-700 dark:text-violet-300">
              <HelpCircle className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                Phím tắt &amp; Giải thích thuật ngữ
              </h2>
              <p className="text-[11px] text-[var(--text-muted)]">
                Review nhanh bằng bàn phím hoặc chuột — hiểu rõ mọi chỉ số trong PrismReview
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* 2-Column Content */}
        <div className="grid flex-1 grid-cols-1 gap-5 overflow-y-auto p-5 md:grid-cols-2">
          {/* Left Column: Keyboard Shortcuts */}
          <section className="flex flex-col gap-2.5">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
              <Keyboard className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />
              <span>Phím tắt tăng tốc</span>
            </div>
            <div className="flex flex-col gap-0.5 rounded-xl bg-[var(--bg-canvas)]/55 p-1.5">
              {SHORTCUTS.map((sc, idx) => (
                <div
                  key={idx}
                  className="flex items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-xs transition-colors hover:bg-[var(--bg-hover)]"
                >
                  <span className="text-[var(--text-secondary)]">{sc.label}</span>
                  <div className="flex shrink-0 items-center gap-1">
                    {sc.keys.map((k, kIdx) => (
                      <kbd
                        key={kIdx}
                        className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-[var(--text-primary)]"
                      >
                        {k}
                      </kbd>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* Right Column: Plain-Vietnamese Glossary */}
          <section className="flex flex-col gap-2.5">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
              <BookOpen className="h-3.5 w-3.5 text-cyan-700 dark:text-cyan-300" />
              <span>Thuật ngữ PrismReview</span>
            </div>
            <div className="flex flex-col gap-2">
              {GLOSSARY.map((item) => (
                <div
                  key={item.term}
                  className="rounded-xl bg-[var(--bg-canvas)]/55 px-3 py-2.5"
                >
                  <div className="text-xs font-semibold text-[var(--text-primary)]">
                    {item.term}
                  </div>
                  <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                    {item.explanation}
                  </p>
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
};

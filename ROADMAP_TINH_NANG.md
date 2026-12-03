# Danh mục tính năng đề xuất – EasyShape5000 & EasyTrace5000

> Đánh dấu `[x]` vào ô khi đã chọn làm / đã hoàn thành.
> Mức ưu tiên: ⭐⭐⭐ cao (giá trị lớn, công sức hợp lý) · ⭐⭐ trung bình · ⭐ để sau.
> Lập ngày 2026-11-27, dựa trên v1.7.0 + các commit easytrace gần đây.

---

## 🎯 A. Làm trước (top 5)

- [x] Lưu/mở project cho EasyShape (tái dùng code trong `easytrace5000/trace-features.js`)
- [x] Import gói Gerber `.zip` cho EasyTrace
- [x] Dogbone fillet cho EasyShape
- [x] Sửa lỗi sắp xếp thứ tự job khi export (chung)
- [x] V-bit tự tính độ rộng cắt, cảnh báo trace bị ăn mòn (EasyTrace)

---

## 🔧 B. Chung cho cả hai app

- [x] ⭐⭐⭐ **Sửa lỗi sắp xếp thứ tự job trong Export Manager**: đang nằm ở "Known Problems" từ v1.6.2, job luôn ra theo thứ tự mặc định
- [x] ⭐⭐⭐ **Mô phỏng bóc vật liệu (stock removal) và phát hiện va chạm**: phát hiện cả chạy dao nhanh G0 xuyên qua phôi
- [x] ⭐⭐⭐ **Ước tính thời gian gia công** theo từng operation, có tính gia tốc, hiển thị trong Export Manager
- [x] ⭐⭐ **Bộ tính feed/speed** (chip load × số me × RPM) theo vật liệu, gắn với tool library
- [x] ⭐⭐ **Preset theo máy và vật liệu** (gỗ, MDF, nhôm, FR4…), mở rộng cơ chế custom JSON
- [x] ⭐ **Arc fitting cho đường 3D/raster** (gom G1 thành G2/G3) để giảm kích thước file

---

## 🟩 C. EasyTrace5000 (PCB)

- [x] ⭐⭐⭐ **V-bit tự tính độ rộng cắt** theo góc và độ sâu thực tế, cảnh báo khi trace bị ăn mòn
- [x] ⭐⭐⭐ **Rest machining cho copper clearing**: dao lớn phá thô, dao nhỏ dọn các khe hẹp
- [x] ⭐⭐⭐ **Import gói Gerber `.zip`** và tự nhận layer theo tên KiCad/EasyEDA/Altium
- [x] ⭐⭐ **Isolation chỉ cho net được chọn** hoặc pad-only, bỏ qua vùng đã có copper pour
- [x] ⭐⭐ **Via/rivet**: xuất danh sách lỗ via riêng để bấm rivet hoặc mạ xuyên lỗ thủ công
- [x] ⭐⭐ **Mở rộng DRC**: kiểm tra annular ring sau khi khoan, trace bị cắt đứt sau isolation, lỗ nhỏ hơn mũi khoan nhỏ nhất
- [x] ⭐⭐ **Fiducial / camera alignment**: chọn 2–3 điểm chuẩn để bù xoay/lệch khi lật mặt
- [x] ⭐⭐ **Mouse bites / V-score** cho panelization
- [x] ⭐ **Import IPC-2581 / ODB++** hoặc file `.kicad_pcb` trực tiếp — *đã có .kicad_pcb + IPC-2581; ODB++ chưa làm*

---

## 🟦 D. EasyShape5000 (CNC router)

- [x] ⭐⭐⭐ **Lưu/mở project** (`.easyshape.json`): scene graph, bucket, tham số
- [x] ⭐⭐⭐ **Import DXF** (và PDF/EPS dạng vector) — *đã có DXF; PDF/EPS chưa làm*
- [x] ⭐⭐⭐ **Công cụ Text** với font TTF/OTF (opentype.js), single-line font cho engrave
- [x] ⭐⭐⭐ **Adaptive / trochoidal clearing** (tải dao không đổi)
- [x] ⭐⭐⭐ **Dogbone / T-bone fillet** tự động cho góc trong (đồ gỗ lắp ghép)
- [x] ⭐⭐ **Rest machining** cho pocket và 3D relief
- [x] ⭐⭐ **Lead-in/lead-out** dạng cung cho profile, cùng tùy chọn overcut
- [x] ⭐⭐ **Chamfer/vát mép** bằng V-bit dọc theo profile
- [x] ⭐⭐ **Nesting tự động** (xếp nhiều chi tiết lên tấm để tiết kiệm phôi)
- [x] ⭐⭐ **Inlay V-carve** (male/female, tính bù chiều sâu)
- [x] ⭐⭐ **Sửa Mold Mode** (đảo relief), đang ghi ở "Known Problems"
- [x] ⭐⭐ **Snap, căn chỉnh, phân bố và array** (lưới, tròn) trong scene
- [x] ⭐ **Thread milling và helical bore** (đã có helix, chỉ cần thêm operation)
- [x] ⭐ **Waterline / Z-level finishing** cho 3D relief
- [x] ⭐ **Rotary 2.5D**: profile, pocket, engrave quấn quanh trục A (`TODO(rotary-2.5d)`)

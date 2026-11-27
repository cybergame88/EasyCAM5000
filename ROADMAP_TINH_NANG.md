# Danh mục tính năng đề xuất – EasyShape5000 & EasyTrace5000

> Đánh dấu `[x]` vào ô khi đã chọn làm / đã hoàn thành.
> Mức ưu tiên: ⭐⭐⭐ cao (giá trị lớn, công sức hợp lý) · ⭐⭐ trung bình · ⭐ để sau.
> Lập ngày 2026-11-27, dựa trên v1.7.0 + các commit easytrace gần đây.

---

## 🎯 Làm trước (top 5)

- [ ] Lưu/mở project cho EasyShape (tái dùng code trong `easytrace5000/trace-features.js`)
- [ ] Import gói Gerber `.zip` cho EasyTrace
- [ ] Dogbone fillet cho EasyShape
- [ ] Sửa lỗi sắp xếp thứ tự job khi export (chung)
- [ ] V-bit tự tính độ rộng cắt, cảnh báo trace bị ăn mòn (EasyTrace)

---

## 🔧 Chung cho cả hai app

- [ ] ⭐⭐⭐ **Sửa lỗi sắp xếp thứ tự job trong Export Manager**: đang nằm ở "Known Problems" từ v1.6.2, job luôn ra theo thứ tự mặc định
- [ ] ⭐⭐⭐ **Mô phỏng bóc vật liệu (stock removal) và phát hiện va chạm**: phát hiện cả chạy dao nhanh G0 xuyên qua phôi
- [ ] ⭐⭐⭐ **Ước tính thời gian gia công** theo từng operation, có tính gia tốc, hiển thị trong Export Manager
- [ ] ⭐⭐ **Bộ tính feed/speed** (chip load × số me × RPM) theo vật liệu, gắn với tool library
- [ ] ⭐⭐ **Xem lại G-code**: mở file `.nc`, tua từng dòng trên 3D, highlight dòng ↔ đoạn đường dao
- [ ] ⭐⭐ **Gửi G-code trực tiếp qua Web Serial** (GRBL/grblHAL): jog, zero, probe
- [ ] ⭐⭐ **Preset theo máy và vật liệu** (gỗ, MDF, nhôm, FR4…), mở rộng cơ chế custom JSON
- [ ] ⭐ **Arc fitting cho đường 3D/raster** (gom G1 thành G2/G3) để giảm kích thước file

---

## 🟩 EasyTrace5000 (PCB)

- [ ] ⭐⭐⭐ **V-bit tự tính độ rộng cắt** theo góc và độ sâu thực tế, cảnh báo khi trace bị ăn mòn
- [ ] ⭐⭐⭐ **Rest machining cho copper clearing**: dao lớn phá thô, dao nhỏ dọn các khe hẹp
- [ ] ⭐⭐⭐ **Import gói Gerber `.zip`** và tự nhận layer theo tên KiCad/EasyEDA/Altium
- [ ] ⭐⭐ **Hỗ trợ auto-leveling theo post-processor**
  - [ ] LinuxCNC / Mach3 / UCCNC: G-code tự probe lưới G38.2, lưu kết quả vào biến rồi nội suy Z (kiểu pcb2gcode)
  - [ ] Makera / Carvera / Marlin: chèn lệnh autolevel có sẵn của máy vào header, vùng probe bằng kích thước board
  - [ ] GRBL: xuất G-code probe, rồi nạp file kết quả probe (CSV/log) vào để bù Z *(tùy chọn)*
  - *Ghi chú: auto-leveling hoàn chỉnh cho GRBL thuộc về sender (Candle/bCNC/CNCjs) hoặc tính năng Web Serial ở trên*
- [ ] ⭐⭐ **Isolation chỉ cho net được chọn** hoặc pad-only, bỏ qua vùng đã có copper pour
- [ ] ⭐⭐ **Via/rivet**: xuất danh sách lỗ via riêng để bấm rivet hoặc mạ xuyên lỗ thủ công
- [ ] ⭐⭐ **Mở rộng DRC**: kiểm tra annular ring sau khi khoan, trace bị cắt đứt sau isolation, lỗ nhỏ hơn mũi khoan nhỏ nhất
- [ ] ⭐⭐ **Fiducial / camera alignment**: chọn 2–3 điểm chuẩn để bù xoay/lệch khi lật mặt
- [ ] ⭐⭐ **Mouse bites / V-score** cho panelization
- [ ] ⭐ **Import IPC-2581 / ODB++** hoặc file `.kicad_pcb` trực tiếp
- [ ] ⭐ **Xuất BOM và file pick-and-place**

---

## 🟦 EasyShape5000 (CNC router)

- [ ] ⭐⭐⭐ **Lưu/mở project** (`.easyshape.json`): scene graph, bucket, tham số
- [ ] ⭐⭐⭐ **Import DXF** (và PDF/EPS dạng vector)
- [ ] ⭐⭐⭐ **Công cụ Text** với font TTF/OTF (opentype.js), single-line font cho engrave
- [ ] ⭐⭐⭐ **Adaptive / trochoidal clearing** (tải dao không đổi)
- [ ] ⭐⭐⭐ **Dogbone / T-bone fillet** tự động cho góc trong (đồ gỗ lắp ghép)
- [ ] ⭐⭐ **Rest machining** cho pocket và 3D relief
- [ ] ⭐⭐ **Lead-in/lead-out** dạng cung cho profile, cùng tùy chọn overcut
- [ ] ⭐⭐ **Chamfer/vát mép** bằng V-bit dọc theo profile
- [ ] ⭐⭐ **Nesting tự động** (xếp nhiều chi tiết lên tấm để tiết kiệm phôi)
- [ ] ⭐⭐ **Inlay V-carve** (male/female, tính bù chiều sâu)
- [ ] ⭐⭐ **Sửa Mold Mode** (đảo relief), đang ghi ở "Known Problems"
- [ ] ⭐⭐ **Snap, căn chỉnh, phân bố và array** (lưới, tròn) trong scene
- [ ] ⭐ **Thread milling và helical bore** (đã có helix, chỉ cần thêm operation)
- [ ] ⭐ **Waterline / Z-level finishing** cho 3D relief
- [ ] ⭐ **Rotary 2.5D**: profile, pocket, engrave quấn quanh trục A (`TODO(rotary-2.5d)`)

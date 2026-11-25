# Hướng dẫn Build và Chạy EasyCAM5000

EasyCAM5000 sử dụng WebAssembly (`clipper2z.wasm`) và ES Modules nên **không thể mở trực tiếp file `index.html` bằng `file://`**, mà cần chạy qua HTTP server cục bộ.

---

## 1. Yêu cầu môi trường

- **Node.js** (khuyến nghị Node 18 trở lên)
- **npm** (đi kèm Node.js)

Cài đặt dependencies (chỉ bắt buộc khi dùng lệnh `build` / `build:prod`):

```bash
npm install
```

---

## 2. Chạy chế độ phát triển (không cần build)

Chạy trực tiếp từ mã nguồn (mọi thay đổi JS/CSS/HTML chỉ cần F5 trình duyệt):

```bash
npm run dev
```

Mặc định server chạy tại `http://localhost:5500`:
- Trang chủ: `http://localhost:5500/`
- **EasyTrace5000 (Phay PCB):** `http://localhost:5500/easytrace5000/`
- **EasyShape5000 (Phay CNC/3D):** `http://localhost:5500/easyshape5000/`

---

## 3. Build bản Production (`dist/`)

### Build thường (dễ debug)
```bash
npm run build
```

### Build Production có nén/minify (giống CI deploy)
```bash
npm run build:prod
```

Kết quả build sẽ được xuất ra thư mục `./dist`.

---

## 4. Build và Chạy ngay bản `dist/`

Lệnh này sẽ tự động build ra `./dist` rồi khởi động server tại cổng `5501`:

```bash
npm run build:run
```

Hoặc nếu đã build trước đó và chỉ muốn chạy lại `./dist`:

```bash
npm run serve:dist
```

Truy cập `http://localhost:5501/easytrace5000/` để kiểm tra bản đã đóng gói.

---

## 5. Danh sách Script trong `package.json`

| Lệnh | Mô tả |
|---|---|
| `npm run dev` | Chạy HTTP server trực tiếp từ mã nguồn (`localhost:5500`) |
| `npm run build` | Build toàn bộ app ra thư mục `./dist` (không minify) |
| `npm run build:prod` | Build toàn bộ app ra `./dist` có minify JS/CSS/HTML |
| `npm run serve:dist` | Chạy HTTP server từ thư mục `./dist` (`localhost:5501`) |
| `npm run build:run` | Thực hiện `npm run build` rồi tự động chạy `npm run serve:dist` |
| `npm run tauri:dev` | Chạy ứng dụng desktop Tauri ở chế độ dev |
| `npm run tauri:build` | Build `./dist` và đóng gói file chạy desktop (`.exe`/`.msi`, `.dmg`, `.AppImage`/`.deb`) |

---

## 6. Đóng gói & Chạy Đa Nền Tảng (PWA + Tauri Desktop)

### Cách A: Cài đặt dưới dạng PWA (Windows / macOS / Linux qua trình duyệt)
1. Chạy `npm run build:run` (hoặc deploy thư mục `./dist` lên web HTTPS).
2. Mở bằng Chrome / Edge (`http://localhost:5501/easytrace5000/`).
3. Bấm biểu tượng **Install App** trên thanh địa chỉ trình duyệt. Service Worker ([sw.js](./sw.js)) sẽ tự động cache tài nguyên (`clipper2z.wasm`, HTML, JS) để chạy offline như ứng dụng độc lập.

### Cách B: Build file chạy Desktop Native bằng Tauri v2
- **Yêu cầu thêm:** Đã cài **Rust (`cargo` / `rustc`)** (và trên Linux cần `libwebkit2gtk-4.1-dev`, trên Windows cần WebView2 có sẵn trên Win 10/11).
- Chạy thử ở chế độ desktop dev:
  ```bash
  npm run tauri:dev
  ```
- Đóng gói ra file cài đặt / file chạy (`src-tauri/target/release/bundle/`):
  ```bash
  npm install
  npm run tauri:build
  ```
- Để build đồng thời cả **Windows, macOS và Linux**, repository đã có sẵn GitHub Actions workflow tại [.github/workflows/desktop-build.yml](./.github/workflows/desktop-build.yml) (chạy khi push tag `v*` hoặc bấm *Run workflow* thủ công trên GitHub).

---

## 7. Hướng dẫn nhanh tính năng Double-Sided PCB (EasyTrace5000)

1. Mở `http://localhost:5500/easytrace5000/`.
2. Nạp các file Gerber mặt trên (`.gtl`), mặt dưới (`.gbl`), file khoan (`.drl`) và viền board (`.gko`).
3. Trong mục **Board Placement** (cột trái), bật **Double-Sided PCB**:
   - Chọn **Flip Axis**: `Horizontal (Mirror X)` (lật ngang như lật trang sách) hoặc `Vertical (Mirror Y)`.
   - Chọn **Alignment Method**:
     - **Alignment Pins (Drill Holes):** Bấm **Create Alignment Pins** để tạo cặp lỗ chốt định vị nằm trên trục lật ở **Side 1 (Top)**.
     - **Fixed Jig / Fence Stops:** Lật theo cữ cố định không cần khoan lỗ định vị — nhập tọa độ góc tựa mặt 1 (vd: `(0, 0)`) và tọa độ góc tựa mặt 2 sau khi lật (vd: `(200, 0)`).
   - Kiểm tra/chuyển đổi mặt gia công cho từng file bằng badge `TOP` / `BOT` trên cây Operations.
   - Chuyển góc nhìn **View Side** (`Top` / `Bottom (Flipped)`) để kiểm tra trước khi xuất.
4. Mở **Export Manager** để xuất G-code: hệ thống tự động tách rõ file cho **Side 1 (`side1-top`)** (khoan chốt định vị + phay mặt trên) và **Side 2 (`side2-bottom-flipped`)** (đã mirror đúng trục lật).

---

## 8. Các tính năng nâng cao trên EasyTrace5000

- **Xóa sạch toàn bộ đồng thừa (Unused Copper Clearing):** Chọn **Actions → Clear Unused Copper** để tự động tính vùng đồng thừa (`Cutout − Isolation`) và tạo operation `clearing` cho mặt đang hiển thị.
- **Panelization (Ghép mảng nhiều board):** Trong **Board Placement → Panelization (Board Array)**, nhập số cột (`Cols`), số hàng (`Rows`), khoảng cách (`Gap X`, `Gap Y`) rồi bấm **Apply Panel** (hoặc **Reset 1x1** để khôi phục).
- **Lưu / Mở Project & Undo/Redo:**
  - Chọn **Actions → Save Project (`.easytrace.json`)** để lưu toàn bộ file nguồn, thông số dao, vị trí board, chế độ 2 mặt và cấu hình ghép mảng; chọn **Actions → Open Project…** để mở lại.
  - Dùng nút `↶` / `↷` trên thanh công cụ hoặc phím tắt `Ctrl+Z` / `Ctrl+Y` để hoàn tác / làm lại.
- **Khắc Silkscreen (`.gto`/`.gbo`) & Mở Solder Mask (`.gts`/`.gbs`):** Nạp trực tiếp từ 2 nhóm mới trong cây Operations bên trái; hệ thống tự động nhận diện mặt `TOP` / `BOT`.
- **3D Toolpath Simulator:** Khi chuyển sang chế độ 3D (`F2`) sau khi tính toolpath, thanh điều khiển nổi ở đáy màn hình cho phép bấm **Play/Pause**, **Stop**, kéo thanh tua tiến độ và chọn tốc độ (`1x`–`50x`).
- **Hiển thị 2 lớp đồng Trên/Dưới trong 3D:** Khi bật **Double-Sided PCB**, lớp đồng/silkscreen/soldermask của mặt đối diện tự động hiển thị ở mặt dưới phôi FR4 trong chế độ 3D.
- **Cảnh báo lỗi đường mạch (CAM DRC):** Chọn **Actions → Run CAM DRC Check** để phát hiện khe hở pad nhỏ hơn đường kính dao, đường mạch quá mảnh, độ sâu khoan/cutout nông hơn độ dày phôi hoặc offset lỗi thời; các vị trí lỗi được khoanh đỏ trực tiếp trên canvas 2D.

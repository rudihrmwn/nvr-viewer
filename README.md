# CCTV Monitor (aman) - login + pengaturan

Satu server kecil yang menjadi satu-satunya pintu masuk ke kamera:

- **Login** dengan peran *admin* (lihat kamera + ubah pengaturan) dan *viewer* (hanya lihat).
- go2rtc dijalankan oleh server ini dan **hanya mendengarkan di 127.0.0.1**, jadi tidak bisa diakses langsung dari jaringan.
- Video diteruskan hanya untuk pengguna yang sudah login; jalur go2rtc lain (config, restart, daftar stream beserta password NVR) **tidak** diteruskan.
- Pengaturan NVR, nama kamera, pengguna, dan log ada di halaman **Pengaturan** (khusus admin). Tidak ada file YAML/JSON yang perlu diedit.
- **Banyak NVR** (sampai 16): tambah/hapus NVR di Pengaturan, masing-masing dengan merek, IP, port, akun, jumlah channel, dan nama kamera sendiri. Di halaman kamera muncul pilihan NVR (atau "Semua NVR"); pilihan diingat per browser.

## Kebutuhan
1. **Node.js** versi LTS (https://nodejs.org) - tanpa paket tambahan.
2. **go2rtc.exe** (https://github.com/AlexxIT/go2rtc/releases, `go2rtc_win64.zip`) - letakkan di folder ini, di samping `server.js`.

## Menjalankan
1. Hentikan go2rtc lama yang masih berjalan (Task Manager), dan jangan jalankan manual lagi.
2. Klik dua kali `start.bat`. Izinkan di Windows Firewall bila ditanya (jaringan privat).
3. Di **komputer server**, buka `http://localhost:8080/setup` dan buat akun admin pertama.
   (Halaman ini sengaja hanya bisa dibuka dari komputer server itu sendiri.)
4. Masuk, klik **Pengaturan**, isi IP, port, user, password NVR, jumlah channel, lalu **Tes koneksi** dan **Simpan & terapkan**. Untuk NVR tambahan klik **+ Tambah NVR**.
5. Dari komputer lain di jaringan: `http://IP-KOMPUTER-SERVER:8080/`.

Port 8080 dipilih agar tidak bentrok dengan Apache/XAMPP di port 80. Port bisa diganti lewat variabel lingkungan `PORT` atau `server.port` di `data/settings.json`.

## Yang dilakukan "Tes koneksi"
Menghubungi NVR dan mengirim perintah RTSP sederhana, lalu menjelaskan hasilnya: berhasil, ditolak (port salah/port-forward), timeout (IP/jaringan), atau diputus tanpa jawaban (biasanya daftar IP yang diizinkan di NVR).

## Keamanan - baca ini
- Tanpa HTTPS, password login terkirim polos di jaringan. Aman untuk jaringan lokal tepercaya. **Untuk akses dari internet gunakan VPN (Tailscale/WireGuard)**, jangan membuka port 8080 langsung ke internet.
- Jika ingin HTTPS, letakkan `cert.pem` dan `key.pem` di folder `data/`; server otomatis memakai HTTPS (cookie jadi `Secure`). Contoh sertifikat sendiri:
  `openssl req -x509 -newkey rsa:2048 -nodes -keyout data/key.pem -out data/cert.pem -days 825 -subj "/CN=cctv"`
- Login dikunci 5 menit setelah 5 kali salah dari alamat yang sama. Password disimpan sebagai hash (scrypt). Sesi habis setelah 12 jam tidak aktif.
- Folder `data/` berisi password NVR (di `settings.json` dan `go2rtc.json`) dan hash pengguna. Jangan dibagikan.
- WebRTC mengirim video langsung lewat port 8555 (jaringan lokal). Jika diblokir firewall, halaman otomatis memakai MSE/HLS yang lewat port 8080.
- Lupa password admin: hentikan server, hapus `data/users.json`, jalankan lagi, lalu buat admin baru lewat `/setup` di komputer server.

## Di Proxmox LXC / Debian / Ubuntu (tanpa Windows)
1. Buat container Debian 12 (1 core, 512 MB RAM, disk 4 GB, unprivileged cukup), IP tetap, satu jaringan/VLAN yang bisa menjangkau NVR.
2. Kirim `cctv-secure.zip` ke container dan jalankan sebagai root:
   ```
   apt update && apt install -y unzip
   unzip cctv-secure.zip && bash cctv-secure/install-lxc.sh
   ```
   Skrip memasang Node.js (jika belum ada, versi 18+), mengunduh go2rtc sesuai arsitektur, membuat user sistem `cctv`, menanyakan username/password admin, lalu memasang dan menjalankan layanan `cctv` di `/opt/cctv`.
3. Buka `http://IP-CONTAINER:8080/`, masuk, lalu isi data NVR di **Pengaturan**.
- Log: `journalctl -u cctv -f`. Mulai ulang: `systemctl restart cctv`.
- Memperbarui program: ekstrak zip yang baru dan jalankan `install-lxc.sh` lagi; folder `data/` (akun dan pengaturan) tidak berubah.
- Lupa password admin: `printf 'admin\nPASSWORD_BARU\n' | (cd /opt/cctv && runuser -u cctv -- node server.js --create-admin)`
- Jika Proxmox Firewall aktif, izinkan TCP 8080 dan 8555 ke container.

## Nama kamera dari NVR
Di Pengaturan, tiap NVR punya tombol **Ambil nama kamera dari NVR**. Nama channel dibaca lewat antarmuka web NVR (Dahua: `configManager.cgi`, Hikvision: ISAPI) memakai user/password NVR yang sama.
- Isi **Port web NVR** (bukan port RTSP; bawaan 80). Akun harus punya izin membaca konfigurasi.
- Nama masuk ke kolom "Nama kamera" dan masih bisa diedit; klik **Simpan & terapkan** untuk menyimpan. Tombol ini hanya mengisi nama, tidak mengubah kamera lain.
- Hanya HTTP biasa dan login Digest/Basic yang didukung (bukan HTTPS dengan sertifikat sendiri).

## Zero channel (tampilan bawaan)
Zero channel = gambar gabungan semua kamera yang disusun NVR sendiri (channel tambahan di NVR), jadi satu layar cukup untuk memantau semuanya dengan satu stream saja. Tombol **Zero channel** muncul paling kiri di halaman kamera dan menjadi tampilan bawaan. Memilih 1x1 sampai 6x6 mengganti ke tampilan per kamera, dan pilihan itu diingat di browser tersebut.
- Satu NVR = 1 layar penuh. Bila "Semua NVR" dipilih dan ada beberapa NVR, tiap NVR mendapat satu kotak; pilih NVR tertentu di daftar untuk 1 layar.
- Pengaturan per NVR: kotak centang **Zero channel** (aktif bawaan, hanya Dahua) dan **Nomor channel Zero**. Dikosongkan = otomatis jumlah channel + 1 (NVR 64 channel memakai channel 65); isi angka bila NVR Anda memakai nomor lain (0 untuk model yang menamainya channel 0).
- Fitur Zero-Channel harus aktif di NVR (di menu pengaturan encode NVR) dan tidak semua model mendukung. Bila tidak aktif, layar tampil hitam; matikan kotak centang di Pengaturan agar tampilan bawaan kembali ke per kamera.
- Alamat stream: `rtsp://.../cam/realmonitor?channel=<nomor zero>&subtype=0` (utama, dipakai saat 1-2 layar) dan `subtype=1` (sub, saat banyak NVR).

## Pemantauan NVR (menu "Pemantauan" dan "Laporan uptime")
Server menanyai tiap NVR (Dahua, lewat HTTP API + login Digest) setiap interval (bawaan 15 menit, bisa 5-60 di Pengaturan) dan mencatat hasilnya di `data/monitor/YYYY-MM.jsonl` (disimpan 400 hari).
- **Rekaman**: garis waktu per kamera per hari. Hijau = merekam, kuning = terhubung tetapi NVR tidak merekam, merah = kamera offline, merah tua = NVR tidak terjangkau, abu = belum ada data / tidak dipantau. Kisi 5 menit; tiap pengecekan mengisi sepanjang intervalnya, jadi mengganti interval tidak merusak riwayat.
- **Kesehatan NVR & HDD**: model, no. seri, selisih jam NVR (peringatan > 2 menit, kritis > 15 menit), status tiap disk, suhu (peringatan >= 50 C, kritis >= 60 C), kapasitas terpakai, penilaian kesehatan ringkas dari NVR bila ada, total waktu menyala.
- **Laporan uptime**: per bulan, per NVR atau semua, siap cetak A4 (tombol Cetak / Simpan PDF).
- Per NVR di Pengaturan: **Pantau NVR ini**, **Mode rekaman** (24 jam, atau hanya gerakan: "terhubung" dianggap normal), dan **Channel tidak dipantau** (mis. `5,7-9`).
- Semua pengguna boleh melihat; hanya admin yang boleh "Periksa sekarang".

Arti angka: *Online* = kamera terhubung ke NVR. *Merekam* = NVR melaporkan kamera sedang merekam. Bila NVR tidak terjangkau, kamera dihitung tidak merekam tetapi tidak dihitung offline. Gangguan yang lebih pendek dari interval bisa terlewat; durasi adalah perkiraan. Jika server ini mati, periode itu tampil "belum ada data" dan masuk ke angka Kelengkapan data, bukan dianggap gangguan.

Batasan: beban CPU dan data SMART lengkap tidak tersedia lewat API Dahua yang dipakai. Yang ditampilkan adalah status disk, suhu, dan penilaian ringkas. Fitur ini ditulis berdasarkan dokumentasi HTTP API Dahua dan diuji dengan NVR tiruan; firmware tertentu bisa menjawab berbeda (ada cadangan untuk firmware lama). Akun NVR yang dipakai cukup akun baca saja.

**Hari rekaman per channel** (Pemantauan → tab *Hari rekaman*, dan bagian di Laporan uptime): untuk tiap channel ditampilkan rekaman tertua yang masih ada di NVR, rentang hari tersimpan, jumlah hari yang ada rekamannya, celah (hari tanpa rekaman di antara rekaman tertua dan hari ini), dan tampilan 4 bulan terakhir (satu baris per bulan, kolom tanggal 1-31). Di laporan bulanan ada kolom "Hari ada rekaman bulan ini".
- Dibaca dari daftar file rekaman NVR (`mediaFileFind`). Pembacaan pertama membaca 90 hari terakhir (bisa beberapa menit untuk NVR besar; hari yang lebih lama dari 90 hari tidak dibaca dan tampil abu-abu, kecuali sudah tercatat sebelumnya). Rekaman tertua tetap dicari sampai 400 hari; setelahnya otomatis tiap pukul 03.30 dan hanya memeriksa hari ini dan kemarin. Admin bisa menekan "Perbarui sekarang".
- "Hari ada rekaman" = ada minimal satu file rekaman pada hari itu (tanggal menurut jam NVR), bukan berarti 24 jam penuh. Ukuran 24 jam ada di "Ketersediaan rekaman".
- Hari yang pernah tercatat ada rekaman tetap dihitung walau rekamannya kemudian tertimpa. Bulan yang belum pernah dipantau dan sudah tertimpa tampil "belum tercatat".
- Bila sebagian pembacaan gagal (NVR sibuk, waktu habis), hari itu ditandai "belum terbaca" (kotak abu-abu) dan dicoba lagi otomatis tiap 10 menit; pesan galat pertama ditampilkan di bawah nama NVR. Kotak abu-abu bukan berarti tidak ada rekaman.
- Data disimpan di `data/monitor/recdays.json`.

## Jaringan, PoE, topologi (SNMP) dan alert Telegram
**Switch (Pengaturan → Switch (SNMP))**: isi alamat IP, port UDP (161) dan *community* SNMP v2c (hanya baca) tiap switch, klik **Tes & baca port**, lalu petakan port ke kamera/NVR/switch lain. Di switch, SNMP harus aktif dan mengizinkan alamat server ini. Tidak perlu memasang paket tambahan (klien SNMP sudah ada di dalam aplikasi). SNMP v3 belum didukung.
- Halaman **Jaringan** (semua pengguna): *Topologi* (NVR - switch - kamera, warna mengikuti status NVR, garis putus-putus = link putus, biru tebal = PoE memberi daya), *Switch & PoE* (status port, kecepatan, status PoE, kelas, anggaran daya, perangkat terdeteksi lewat LLDP atau tabel MAC), dan *Kejadian* (riwayat port putus/tersambung).
- Dibaca lewat MIB standar: IF-MIB, POWER-ETHERNET-MIB (RFC 3621), LLDP-MIB, BRIDGE/Q-BRIDGE-MIB. Daya per port **tidak** ada di MIB standar, jadi yang tampil adalah status deteksi PoE, kelas, dan total anggaran daya. Switch tertentu perlu MIB merek sendiri untuk itu (belum dibuat).
- Indeks PoE (grup.port) dipetakan ke port fisik menurut urutan. Jika status PoE tampak bergeser satu port, ubah **Geseran indeks PoE** pada switch tersebut.
- Pemetaan port ke kamera dibuat manual. Alamat MAC kamera tampak di tabel port untuk membantu mencocokkan.

**Alert Telegram (Pengaturan → Alert Telegram)**: buat bot lewat @BotFather, tempel token, klik *Cari Chat ID*, *Kirim pesan tes*, lalu aktifkan. Yang dikirim: kamera offline, kamera terhubung tetapi tidak merekam, HDD bermasalah (SMART ringkas, suhu, error disk, tidak ada HDD), jam NVR melenceng > 15 menit, NVR atau switch tidak terjangkau, login NVR ditolak, port terpetakan putus, gangguan PoE, beban PoE >= 90%, error paket terus-menerus pada port terpetakan. Disertai pesan "pulih".
- Masalah baru dikirim setelah terlihat pada N pengecekan berturut-turut (bawaan 2) agar gangguan sesaat tidak membuat alarm palsu. NVR/switch tidak terjangkau dikirim langsung.
- Satu pesan per NVR/switch tiap siklus (dikelompokkan). Bila NVR tidak terjangkau, hanya itu yang dikirim (kamera di dalamnya tidak dibanjiri). Bisa diatur agar masalah yang belum pulih diingatkan lagi tiap 1/4/12/24 jam.
- Bila pengiriman gagal (mis. tidak ada internet), dicoba lagi di siklus berikutnya. Data yang sudah lebih tua dari 3 interval (mis. server baru menyala) tidak dipakai.
- Token disimpan di `data/settings.json` (izin 600) dan tidak pernah dikirim balik ke browser.

## Kamera langsung (RTSP, tanpa NVR)

Di **Pengaturan → Kamera langsung (RTSP)** tambahkan kamera tunggal: nama, alamat RTSP, username/password, dan sub-stream (opsional).
Tombol **Tes koneksi** memeriksa login, path, dan codec (H.264/H.265). Kamera muncul di halaman kamera pada pilihan **Kamera langsung**
(juga di "Semua NVR"). Tanpa sub-stream, satu stream dipakai untuk grid dan perbesar. Hanya `rtsp://` dan `rtsps://` yang diterima.
Password disimpan di `data/settings.json` (izin 600) dan tidak pernah dikirim balik ke browser.
Di jendela **Perbesar** ada tombol **Ambil gambar** yang menyimpan frame saat ini sebagai PNG.
Kamera langsung ikut dipantau (centang **Pantau**): dicek tiap interval pemantauan lewat RTSP DESCRIBE, hasilnya tampil di Pemantauan → Kesehatan (status, sejak kapan, codec, uptime 7/30 hari), dan alert Telegram dikirim bila tidak terhubung (dengan penyebab: timeout, port tertutup, atau login salah) serta saat pulih. Berkas baru: `camwatch.js`, `rtspprobe.js`.

## Sidebar daftar kamera

Di halaman kamera ada sidebar nama channel di sisi kiri, **tersembunyi (minimize) secara bawaan**. Buka dengan tombol `»` atau tekan **B**. Isinya semua kamera, dikelompokkan per NVR (termasuk "Kamera langsung"), dengan kolom cari. Klik nama kamera untuk menampilkannya **1x1** dengan stream utama; tombol ◀ ▶ atau tombol panah kiri/kanan pindah ke kamera sebelumnya/berikutnya. Tombol Zero channel atau 1x1…6x6 mengembalikan tampilan grid.

## View (layout kustom)

Di header halaman kamera: pilih view tersimpan, **＋ View** untuk membuat baru, **Ubah** untuk mengedit view yang sedang tampil. Di editor: pilih layout awal (1x1 s/d 5x4, "1 besar + N kecil", dsb.) atau mulai dari kosong, atur jumlah kolom/baris (maks 12), klik **+** untuk menambah kotak, klik kotak untuk memilih kamera (termasuk Zero channel dan kamera langsung) dan mengubah lebar/tinggi kotak, **Isi otomatis** untuk mengisi kotak kosong. Kotak besar (>= 20% layar) memakai stream utama. View bisa dihapus lewat **Hapus view**; **Simpan sebagai baru** menggandakan. Admin bisa membagikan view ke semua pengguna; pengguna lain hanya melihat. Disimpan di `data/views.json`. Dari sidebar, bagian "View" membuka view; panah ◀ ▶ berpindah antar view.

## Log dan alarm NVR (halaman "Log & alarm NVR", khusus admin)

Aplikasi membaca log NVR Dahua (`/cgi-bin/log.cgi`, hanya baca) tiap 5 menit dan menyimpan salinannya di `data/nvrlog/` (bawaan 60 hari). Halaman **Log & alarm NVR** (dari menu Pemantauan) menampilkan kejadian per NVR dengan filter tanggal, kategori (akun, alarm, penyimpanan, konfigurasi, sistem, rekaman), tingkat (info/perhatian/serius) dan pencarian teks, serta tombol **Unduh CSV** dan **Ambil dari NVR** (baca sekarang). Kejadian baru bertingkat perhatian/serius pada kategori yang dipilih (bawaan: akun, alarm, penyimpanan, konfigurasi) dikirim ke Telegram, mis. gagal login atau perubahan konfigurasi. Pemuatan pertama tidak mengirim alert.
- **Tautan ke rekaman:** tiap baris punya tautan **▶ Putar** yang langsung memutar video layar penuh (halaman `/watch`) pada kamera dan jam kejadian, mulai 30 detik sebelumnya, dengan tombol mundur/maju 1 menit dan tautan ke playback lengkap. Bila belum login, Anda diarahkan ke login lalu kembali ke video. Pesan Telegram ikut memuat tautan "▶ Rekaman" bila **Alamat aplikasi** diisi (Pengaturan → Jaringan & Telegram, mis. `http://192.168.1.10:8080`). Pembukanya harus login dan berada di jaringan yang bisa menjangkau alamat itu (LAN atau VPN). Kanal diambil dari teks log; bila log tidak menyebut kanal, playback dibuka pada jam kejadian dan kamera dipilih sendiri. Bila nomor kanal bergeser satu, centang "Nomor kanal di log NVR dimulai dari 0".
- Format log berbeda tiap model dan firmware, dan kategori ditentukan dari kata kunci pada teks log. Bila daftar kosong atau kategorinya meleset, buka bagian **Diagnosis** di halaman itu untuk melihat jawaban mentah NVR.
- Hanya Dahua. Log hanya dapat dilihat admin karena memuat nama pengguna dan alamat IP.

## Memilih alert Telegram

Pengaturan → Jaringan & Telegram → **Pilih alert yang dikirim (per perangkat)**. Tiap baris adalah satu perangkat dengan jenis alert miliknya:
- **NVR:** tidak terjangkau, HDD, jam NVR, kamera offline, tidak merekam, log & alarm NVR
- **Switch:** tidak terjangkau, port putus, PoE, error paket
- **Kamera langsung:** kamera putus

Centang = dikirim ke Telegram. Yang tidak dicentang tidak dikirim, tetapi tetap tampil di halaman Pemantauan dan Jaringan. Kategori log NVR yang dikirim (akun, alarm, penyimpanan, konfigurasi) dipilih di halaman Log & alarm NVR.

## Berita acara serah terima switch

Halaman `/handover` (tautan "Serah terima switch" di halaman Jaringan) membuat berita acara A4 per switch dari data SNMP terakhir: identitas switch, uptime, ringkasan port dan beban PoE, tabel port (perangkat/kamera tujuan beserta status rekamnya di NVR, link, kecepatan, status dan kelas PoE, tetangga LLDP, error), kolom centang "Cek" dan "Catatan" untuk pemeriksaan fisik, daftar temuan otomatis (port putus, gangguan PoE, kamera offline atau tidak merekam), dan tanda tangan Penyerah/Penerima/Mengetahui. Judul proyek, lokasi, tanggal, dan nama penandatangan diisi di bilah atas. Cetak lewat tombol **Cetak / Simpan PDF**. Port yang tampil adalah yang terpetakan atau aktif; centang "Tampilkan semua port" untuk semuanya.

## Playback dan salinan bukti rekaman

- **Playback** (`/playback`, tombol "Playback" di halaman kamera): pilih NVR, kamera, dan tanggal; daftar file rekaman dibaca dari NVR (Dahua). Klik **Putar** untuk memutar satu file, atau isi **Putar mulai jam** untuk melompat ke jam tertentu. Stream playback dibuat sementara di go2rtc dan dihapus otomatis (satu putaran per pengguna, maksimal 6 sekaligus, hilang setelah 30 menit).
- **Salinan bukti** (`/evidence`, khusus admin): tombol **Bukti** pada daftar rekaman mengunduh file `.dav` asli dari NVR ke server (`data/evidence/<ID>/`). SHA-256 dihitung saat file mengalir dan dicatat bersama manifest (NVR, model, channel, waktu rekaman, jam NVR vs server, pembuat, IP, catatan).
  - **Verifikasi** menghitung ulang SHA-256 dan membandingkannya dengan catatan; file yang berubah satu byte pun terdeteksi.
  - **Log kustodi** (`custody.jsonl`) mencatat siapa membuat, memverifikasi, mengunduh, atau menghapus; tiap baris memuat hash baris sebelumnya, jadi pengubahan log terdeteksi (tab "Log kustodi" menampilkan status rantai).
  - **Cetak berita acara**: halaman A4 berisi data sumber, hash, dan kolom tanda tangan.
  - **Klip bersih**: file `.dav` dari NVR berupa blok disk utuh, jadi bisa berisi data lama di awal dan padding di akhir (pemutar menampilkan gambar tanggal lain atau durasi aneh). Setelah unduhan selesai, server otomatis membuat `*_klip.dav`: potongan byte-per-byte hanya dari bingkai dalam rentang waktu rekaman (±15 dtk), dengan SHA-256 sendiri. File mentah tetap disimpan sebagai bukti utama; klip bersih dipakai untuk ditonton dan untuk MP4. Untuk salinan lama ada tombol "Buat klip bersih".
  - **MP4** (opsional): bila `ffmpeg` terpasang di server (`apt install ffmpeg`), tombol "Buat salinan MP4" membuat salinan untuk ditonton, dengan hash sendiri. Bukti utama tetap `.dav`.
- Di **Pengaturan → Playback & salinan bukti**: izinkan pengguna biasa memutar rekaman (unduh tetap khusus admin) dan batas penyimpanan bukti (default 20 GB). Unduhan ditolak bila batas atau ruang disk tidak cukup.
- Hanya NVR Dahua. Akun NVR yang dipakai perlu izin playback/backup.

## CI/CD (cek otomatis dan deploy ke LXC)

Panduan lengkap: [docs/CICD.md](docs/CICD.md). Ringkas: push/PR menjalankan CI (`.github/workflows/ci.yml`);
tag `v*` menjalankan deploy lewat runner di host Proxmox (`scripts/deploy.sh 104`) dengan cadangan dan rollback otomatis.

## Pembaruan dari versi sebelumnya
Timpa semua `*.js` (server, monitor, nvrhttp, network, alerts, snmpclient) dan folder `public/`, lalu mulai ulang layanan (`systemctl restart cctv`). Pengaturan lama (`data/settings.json`) otomatis dibaca sebagai "NVR 1" lengkap dengan password dan nama kameranya; akun pengguna tidak berubah.

## Berkas
```
server.js        server (login, proxy, API pengaturan)
monitor.js       pengecekan rekaman, kesehatan NVR/HDD, laporan
nvrhttp.js       klien HTTP ke NVR (Digest/Basic)
snmpclient.js    klien SNMP v1/v2c (tanpa dependensi)
network.js       pemantauan switch: port, PoE, LLDP, topologi
alerts.js        alert Telegram
public/          halaman login, setup, viewer (grid 5x5), pengaturan
start.bat        menjalankan server (Windows)
install-lxc.sh   pemasang untuk Debian/Ubuntu/Proxmox LXC
go2rtc.exe       (Anda letakkan sendiri)
data/            dibuat otomatis: users.json, settings.json, go2rtc.json, monitor/, network/, alerts-state.json
```
Pintasan di halaman kamera: ← → ganti halaman, `F` layar penuh, `Esc` tutup perbesaran, klik dua kali kamera untuk memperbesar.

Agar berjalan otomatis saat Windows menyala: Task Scheduler -> Create Task -> trigger "At startup" -> action menjalankan `start.bat`.

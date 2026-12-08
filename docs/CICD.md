# Panduan CI/CD — CCTV Monitor

Tujuan: setiap perubahan kode dicek otomatis (CI), lalu bisa dipasang ke LXC Proxmox
dengan satu langkah (CD) — tanpa upload zip manual. Bila versi baru tidak sehat,
program kembali sendiri ke versi sebelumnya.

## 1. Gambaran alur

```
 laptop ──git push──▶ GitHub ──▶ CI (ci.yml) : cek sintaks + smoke test + cek rahasia
                         │
            git tag v1.x ┘──▶ CD (deploy.yml) ──▶ self-hosted runner (di host Proxmox)
                                                      │  scripts/deploy.sh 104
                                                      ▼
                          LXC 104: cadangkan → kirim file → restart → cek /login → (rollback bila gagal)
```

NVR dan Proxmox ada di jaringan lokal, jadi GitHub tidak bisa menjangkaunya dari internet.
Karena itu tahap deploy dijalankan oleh **self-hosted runner**: program kecil di jaringan Anda
yang *menarik* tugas dari GitHub (hanya koneksi keluar, tanpa membuka port).

## 2. File yang dipakai

| File | Fungsi |
|---|---|
| `.github/workflows/ci.yml` | Berjalan di setiap push ke `main` dan pull request (Node 18, 20, 22). |
| `.github/workflows/deploy.yml` | Berjalan saat tag `v*` dibuat atau dijalankan manual dari tab Actions. |
| `scripts/smoke-test.js` | Menjalankan server di folder sementara: login, proteksi API, semua halaman. |
| `scripts/deploy.sh` | Cadangkan → kirim → restart → cek sehat → rollback otomatis. |

Isi CI: cek sintaks semua `.js` dan skrip shell, smoke test, dan pemeriksaan agar
`data/`, file `.pem/.key`, atau string mirip token bot Telegram tidak ikut ter-commit.

## 3. Persiapan satu kali

### 3.1 Buat repository
1. Buat repo **private** di GitHub (mis. `cctv-secure`).
2. Dari folder proyek:
   ```bash
   git init -b main
   git add .
   git status            # pastikan tidak ada data/, go2rtc, *.zip
   git commit -m "versi awal"
   git remote add origin git@github.com:AKUN/cctv-secure.git
   git push -u origin main
   ```
   `.gitignore` sudah mengecualikan `data/` (akun, token Telegram, kredensial NVR), `go2rtc`, dan `*.zip`.
   **Jangan pernah** meng-commit folder `data/`.

### 3.2 Pasang runner di host Proxmox
Di GitHub: repo → **Settings → Actions → Runners → New self-hosted runner → Linux**.
GitHub menampilkan perintah unduh dan token sekali pakai. Di **Shell host Proxmox**:

```bash
mkdir -p /opt/actions-runner && cd /opt/actions-runner
# ... salin perintah "Download" dan "Configure" dari halaman GitHub, tambahkan label:
export RUNNER_ALLOW_RUNASROOT=1
./config.sh --url https://github.com/AKUN/cctv-secure --token TOKEN_DARI_GITHUB --labels proxmox --unattended
./svc.sh install root && ./svc.sh start      # jadi layanan systemd
./svc.sh status
```

Label `proxmox` harus sama dengan `runs-on: [self-hosted, proxmox]` di `deploy.yml`.
Runner dijalankan sebagai root karena `pct` hanya bisa dipakai root di host.

Host juga perlu Node.js 18+ (dipakai smoke test sebelum deploy) dan `git`:
```bash
node -v || apt-get install -y nodejs git
```

### 3.3 Persetujuan manual sebelum produksi (disarankan)
Repo → **Settings → Environments → New environment** bernama `production` →
aktifkan **Required reviewers** (isi akun Anda). Deploy akan menunggu klik "Approve".

### 3.4 Lindungi branch `main`
**Settings → Branches → Add rule** untuk `main`: *Require a pull request* dan
*Require status checks to pass* (pilih job `test`). Kode yang gagal CI tidak bisa digabung.

## 4. Alur kerja sehari-hari

1. Buat cabang, ubah kode, push, buka pull request → CI otomatis berjalan.
2. CI hijau → gabungkan ke `main` (CI berjalan lagi di `main`).
3. Rilis: beri tag versi.
   ```bash
   git checkout main && git pull
   git tag v1.4.0
   git push origin v1.4.0
   ```
4. Tab **Actions → Deploy** berjalan di runner. Bila `production` memakai reviewer, klik **Approve**.
5. Hasilnya terlihat di log: `==> Sukses (/login = 200)`.

Deploy tanpa tag (mis. memasang ulang `main`): **Actions → Deploy → Run workflow**.

### Yang dilakukan `deploy.sh`
1. Menyalin versi lama ke `/opt/cctv-backup/<waktu>` di dalam container (disimpan 5 terakhir).
2. Mengirim `server.js monitor.js nvrhttp.js network.js alerts.js snmpclient.js rtspprobe.js camwatch.js playback.js nvrlog.js` dan `public/`.
3. `systemctl restart cctv`, lalu mengecek `http://127.0.0.1:8080/login` hingga 20 detik.
4. Bila tidak menjawab 200: otomatis mengembalikan cadangan dan job ditandai gagal.

Folder `data/` (akun, pengaturan, rekaman data pemantauan) **tidak disentuh**.
CT lain atau port lain: `PORT=8081 ./scripts/deploy.sh 105`.

## 5. Rollback manual

Rollback otomatis hanya untuk kegagalan start. Bila versi baru jalan tetapi ada bug:

- **Cara cepat (dari Shell Proxmox)**, pulihkan cadangan terbaru:
  ```bash
  pct exec 104 -- ls -1t /opt/cctv-backup
  B=/opt/cctv-backup/20261128-201500        # ganti dengan nama folder pilihan
  pct exec 104 -- bash -c "rm -rf /opt/cctv/public && cp -a $B/*.js /opt/cctv/ && cp -a $B/public /opt/cctv/ && chown -R cctv:cctv /opt/cctv && systemctl restart cctv"
  ```
- **Cara bersih**: jalankan ulang workflow Deploy pada tag lama
  (Actions → Deploy → Run workflow → pilih tag/commit sebelumnya).
- Sebelum deploy besar, cadangkan juga data: `pct exec 104 -- tar czf /root/data-$(date +%F).tgz -C /opt/cctv data`.

## 6. Keamanan (penting)

- Repo **harus private**. Runner self-hosted menjalankan kode dari repo di host Proxmox Anda;
  pada repo publik, pull request orang asing bisa menjalankan perintah di host.
- Runner di host Proxmox berjalan sebagai root. Batasi: tidak ada kolaborator yang tidak dipercaya,
  aktifkan reviewer pada environment `production`, dan `deploy.yml` hanya dipicu oleh tag/manual
  (bukan oleh pull request).
- Opsi yang lebih ketat: jalankan runner di LXC khusus dan beri akses SSH berbatas ke host,
  atau jalankan deploy dari laptop Anda sendiri tanpa runner:
  `scp -r . root@IP_PROXMOX:/root/cctv-src && ssh root@IP_PROXMOX /root/cctv-src/scripts/deploy.sh 104`.
- Tidak ada rahasia yang disimpan di GitHub: token Telegram dan kredensial NVR ada di `data/` di dalam container.
- Pembaruan GitHub Actions (`actions/checkout@v4`, `setup-node@v4`) boleh diaktifkan lewat Dependabot.

## 7. Tanpa GitHub (Gitea / Forgejo / GitLab lokal)

Alurnya sama. Gitea/Forgejo memakai format workflow yang hampir identik: salin folder
`.github/workflows` ke `.gitea/workflows` (atau `.forgejo/workflows`) lalu pasang `act_runner`
dengan label `proxmox`. Server Git lokal membuat semuanya tetap di jaringan Anda.

## 8. Pemecahan masalah

| Gejala | Penyebab / solusi |
|---|---|
| Job Deploy tertahan "Waiting for a runner" | Runner mati atau label tidak cocok: `./svc.sh status`, cek label `proxmox`. |
| `pct: command not found` | Runner tidak berjalan di host Proxmox (mungkin di VM/LXC). Pasang di host. |
| `File ... tidak ada di ...` | Ada file baru yang belum masuk `FILES` di `scripts/deploy.sh` dan `install-lxc.sh`. |
| CI gagal di "Larang rahasia" | Ada `data/`, `.pem/.key`, atau string mirip token Telegram di repo. Hapus dengan `git rm --cached`, ganti token bila sudah terlanjur terkirim. |
| Smoke test gagal | Lihat blok `--- log server ---` di log CI. Jalankan lokal: `node scripts/smoke-test.js`. |
| Deploy "Gagal sehat" lalu rollback | `pct exec 104 -- journalctl -u cctv -n 50` untuk melihat error versi baru. |

## 9. Menambah file `.js` baru

Daftarkan di tiga tempat agar ikut terpasang: `FILES` di `scripts/deploy.sh`, daftar `for f in ...`
di `install-lxc.sh`, dan (otomatis) CI sudah memeriksa semua `*.js` di root.

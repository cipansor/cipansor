# Alur automation SDLC

Pipeline yang membawa perubahan dari issue yang dilaporkan sampai produksi,
terbagi ke dua jalur yang masing-masing mengerjakan bagian yang paling cocok
untuknya:

- **Automation cloud** (`app.all-hands.dev`) — agen LLM yang membaca konteks dan
  menilai: triase, pelabelan, tinjauan, menulis perbaikan. Ia tidak pernah
  merge, dan menyerahkan keputusan draft/ready kepada manusia atau gerbang
  tinjau.
- **GitHub Actions** — konsekuensi tetap yang harus menyala andal dan tidak
  boleh memakan token: jembatan hasil CI yang men-dispatch gerbang, penyapu
  duplikat, pemeriksaan ketidaksesuaian label, dan deploy. Aturannya ada di
  `.github/scripts/` supaya bisa dijalankan manual.

Jadwal cron cloud dalam **Asia/Jakarta (WIB)**; jadwal GHA dalam **UTC**.
Setiap pemicu komentar membawa guard penulis
`comment.user.login != 'cipansor-bot' && comment.user.type != 'Bot'`, karena
automation memposting lewat akun yang sama dengan pelapor dan tanpa itu akan
memicu dirinya sendiri (insiden #680). Guard-nya penulis komentar, bukan teks
footer: nama akun `cipansor-bot` sudah menandai komentar itu otomatis, jadi
tidak ada footer AI-disclosure yang ditulis (dihapus 2026-10-14). `Bot sebutan`
tidak memakai guard itu; ia memakai `destination: continue_conversation`,
sehingga setiap sebutan tentang satu PR/issue berbagi satu conversation dan
ledakan sebutan tidak menghabiskan kolam sandbox.

**Dua sebutan, dua penanggap.** `@cipansor-bot` membangunkan armada repositori
ini (automation `Bot sebutan` dan kerabatnya). `@openhands` membangunkan
OpenHands GitHub App (`openhands-ai[bot]`), yang membuka conversation OpenHands
Cloud sendiri dan membuka PR. Keduanya dulu menanggapi `@openhands`, sehingga
satu sebutan memicu dua penanggap; dipisah 2026-10-14.

**Satu penulis, satu gerbang.** Hanya `Tiket jadi PR` yang membuka pull request.
Automation lain yang menemukan masalah membuka **issue**, lalu maintainer
menandai issue itu `ready` dan `Tiket jadi PR` yang mengerjakannya. Ini menjaga
satu jalur PR (satu tempat gate, satu bentuk diff) dan membuat penulis PR selalu
`adminypc`.

## Desain target — armada otomatis penuh

Bagian ini adalah **sasaran**, bukan potret keadaan sekarang. **Disetujui
maintainer 2026-10-10**, termasuk keempat pilihan di "Selama publik vs sesudah
privat" dan "Instruksi pelaksanaan". Bagian-bagian
sesudahnya menggambarkan armada apa adanya, dan "Selisih dari keadaan sekarang"
di akhir bagian ini adalah daftar pekerjaannya. Setiap automation, baik cloud
maupun Actions, menyesuaikan diri dengan invarian di bawah. Bila sebuah prompt
atau workflow bertentangan dengan invarian ini, yang dipakai invariannya, dan
pertentangan itu dilaporkan sebagai issue.

### Invarian — berlaku untuk setiap automation

1. **Event dulu, jadwal hanya bila tidak ada event.** Pekerjaan yang dipicu
   sesuatu (issue dibuka, PR hijau, deploy selesai, CI gagal di `main`)
   berjalan pada event itu. Cron hanya untuk pekerjaan yang memang berkala:
   pemburu bug, pemindai standar, pemindai celah uji, audit
   kematangan, dan pengawas armada.
2. **Penilaian oleh agen, konsekuensi pasti oleh Actions.** Apa pun yang harus
   menyala tepat waktu, dapat diuji, dan tidak memakan token (jembatan,
   penyapu, pengawas deploy, pemeriksa label, pembaruan cabang) adalah skrip di
   `.github/scripts/` dengan uji di `apps/api/src/utils/*.guard.test.ts`.
3. **Satu pemilik per langkah.** Hanya satu automation boleh berkomentar
   sebagai pemilik sebuah langkah pada sebuah objek. Triase dan
   label sebuah issue ditulis oleh **satu** automation dalam **satu**
   komentar, yang diperbarui di tempat (bukan ditambah).
4. **Idempoten per kunci.** Setiap tulisan bot membawa penanda
   `<!-- sdlc:<automation>:<kunci> -->`; kuncinya adalah objek ditambah head
   SHA atau id run. Sebelum menulis, automation mencari penandanya. Kalau
   ketemu, ia memperbarui komentar yang ada; kalau tidak, baru menulis. Satu
   masalah, satu issue; satu head, satu review.
5. **Satu penulis PR, satu gerbang.** Hanya `Tiket jadi PR` yang membuka PR,
   dan hanya `Gerbang tinjau PR` yang memberi approve atau minta perubahan.
6. **Batas pekerjaan berjalan (WIP).** `Tiket jadi PR` paling banyak
   memegang **3** PR terbuka sekaligus. Issue `ready` berikutnya menunggu
   antrean, diurutkan menurut prioritas lalu umur.
7. **Saran bot tidak final.** Penulis PR menimbang setiap permintaan gerbang.
   Ia mengikutinya dengan alasan, atau menolaknya dengan alasan dan bukti.
   Sengketa yang tersisa diserahkan ke maintainer sebagai pertanyaan pilihan
   ganda (rekomendasi di urutan pertama). Paling banyak **3 putaran**
   review per PR; sesudah itu PR otomatis menjadi keputusan maintainer.
8. **Keputusan pemilik tidak diambil bot.** Hal yang menjadi wewenang
   yayasan atau maintainer (aturan emas 12) diberi label `decision`. Agen
   menulis riset bersumber, menguji premisnya (termasuk opsi "tidak perlu"),
   lalu menyusun pilihan ganda. Bot tidak pernah memilih.
9. **Rahasia tidak masuk teks publik.** Selama repositori publik, temuan
   keamanan dibuka sebagai **GitHub security advisory privat**, bukan issue.
   Teks publik tidak memuat rahasia, IP, nama sumber daya cloud, atau data
   pribadi (`check-sensitive.py` menolak kasus yang mekanis).
10. **Bukti, bukan klaim.** PR menyertakan perintah yang dijalankan beserta
    keluarannya. Perubahan UI menyertakan tangkapan sebelum/sesudah. Uji
    regresi gagal sebelum perbaikan dan lulus sesudahnya.
11. **Bahasa.** Issue, PR, review, dan komentar ditulis dalam Bahasa Indonesia.
    Judul bagian templat, `Fixes #n`, dan pesan commit tetap seperti
    aturannya.
12. **Pengawas pun diawasi.** Setiap automation meninggalkan jejak run.
    Kegagalan yang **diam** — gerbang yang tidak menjawab, cron yang tidak
    jalan — dideteksi oleh pemeriksa yang tidak bergantung pada automation
    yang diawasinya (pola _dead man's switch_).
13. **Biaya terukur.** Setiap automation punya anggaran token atau menit.
    Laporan pemakaian per automation diperiksa manual setiap minggu, dan
    automation yang melampaui anggarannya berhenti sampai maintainer
    memutuskan.
14. **Mengakui dulu, baru bekerja.** Sebelum menangani apa pun, automation
    menambahkan reaction 👀 pada objek yang ditanganinya (issue, PR, atau
    komentar), supaya orang melihat automation bekerja sebelum jawabannya tiba
    (diminta pengguna 2026-10-13). Pemicu komentar ditangani workflow
    `acknowledge.yml`; automation lain melakukannya dari promptnya.
15. **Issue: komentar dulu, body saat `ready`.** Selama issue belum `ready`,
    triase, kriteria, dan pertanyaan terbuka ditulis sebagai
    **komentar** — percakapan kerja, dengan penanda tetap `<!-- sdlc:triase -->`
    (pemeriksa "belum dijawab" mengenali komentar triase lewat penanda itu, atau
    lewat judul kontrak `## Triase` untuk komentar lama). **Body** issue hanya
    diperbarui saat bot memasang `ready`: ringkasan final ditulis ke body di
    bawah penanda tetap (mis. `<!-- sdlc:triase -->`), diperbarui di tempat. PR berbeda — putusan
    tinjauan dan hasil QA ditulis ke **body** PR di bawah penanda (mis.
    `<!-- sdlc:gerbang -->`), karena PR sudah artefak yang selesai. Setiap body
    dibuka dengan basmalah.
16. **`ready` adalah klaim kuat, dan eksklusif.** `ready` hanya diberikan bila
    automation **sangat yakin**: tujuan jelas, kriteria penerimaan konkret, tanpa
    pertanyaan terbuka. Selama masih ada yang perlu dibahas, diputuskan, atau
    dikritisi, jangan `ready` dulu. `ready` tidak boleh bersama `question` atau
    `blocked` (#814; `blocked` ditambahkan
    2026-11-10 atas keputusan pemilik; `needs-info` dan `pending-maintainer`
    dihapus 2026-11-11 — `question` kini satu-satunya label "masih dibahas").
    `blocked` adalah kontradiksi yang sama:
    issue yang tidak bisa dilanjutkan sampai ketergantungannya selesai bukan
    issue yang bisa diambil kontributor, dan itulah yang dijanjikan `ready`.
    Yang dicabut selalu `ready`, bukan `blocked` — `blocked` membawa informasi
    yang lebih keras, dan mencabutnya akan mengklaim issue itu bisa dimulai lagi.
17. **Hanya `cipansor-bot` yang melabeli.** Label yang dipasang akun lain
    dicabut workflow `label-guard.yml`; tidak ada lagi pengecualian keputusan
    manusia (`bot-implement` dihapus 2026-11-11). Automasi membaca label, jadi
    label manual membuat keduanya berbeda pendapat. Sebaliknya, **mencabut label
    bukan cara membantah bot**: label yang terakhir dipasang `cipansor-bot` lalu
    dicabut seorang manusia **dipasang kembali** — pemicu `unlabeled` pada
    workflow yang sama menjalankan paruh pemulihan `label-guard.sh`, yang membaca
    linimasa event issue dan memulihkan hanya bila aktor `labeled` terakhir
    adalah bot. Tidak dipulihkan bila yang mencabut bot/GitHub App (pencabutan
    itu sengaja: armada mencabut `ready` yang bertentangan, `stale-sweep`,
    `issue-label-sync`), bila linimasa tak terbaca (gagal baca bukan berarti
    "boleh dipulihkan"), atau bila labelnya `ready` dan issue kini ber-`question`
    atau `blocked` (aturan 16 melarangnya). Satu pencabutan yang **ditolak**
    dipulihkan: label **tipe** milik bot saat issue kini memuat tipe **lain** —
    itu pergantian tipe, bukan pencabutan kosong; memulihkannya akan meninggalkan
    dua tipe, yang ditolak `issue-label-sync`. Guard menyimpan tipe yang tersisa,
    menandai `type_conflict=1`, dan workflow memanggil mode `--type-conflict` untuk
    mendispatch pemilik triase — pemilik taksonomi — mencabut tipe yang salah.
    Konflik punya kunci burst sendiri (`triage-conflict-`), terpisah dari kunci
    relabel (`triage-unlabeled-`): pencabutan yang memicu `--relabel` lalu
    pergantian tipe dalam jendela yang sama adalah dua respons berbeda, dan yang
    pertama tak boleh menciutkan yang kedua. Konflik yang ditunda menulis
    checkpoint `pending`, jadi sweep (atau `--recover-ready` pada issue `ready`)
    memulihkannya. Karena kedua jalur sisi itu dapat men-dispatch untuk issue yang
    sama, tiap respons menyimpan run-nya di slot sendiri
    (`triage-sweep-<n>.extra.<jenis>`), dan sweep memeriksa **semua** slot sebelum
    menandai issue selesai: ada yang masih berjalan → tunggu; ada yang gagal →
    dispatch ulang; semua selesai → bersihkan. Tanpa itu, run yang ditulis
    belakangan menimpa ID run yang lebih dulu dan kegagalan sisi tak pernah diulang.
    `rilis-disetujui`/`rilis-ditolak`
    dihapus 2026-11-09: keduanya tidak pernah ada di repo, dan persetujuan rilis
    kini tag `vX.Y.Z`.
18. **Prioritas berbukti.** Prioritas dinilai dari dampak, urgensi, dan risiko;
    apa pun di atas `medium` WAJIB menyebut bukti konkret, tanpa bukti maksimum
    `medium`, dan bila ragu pilih yang lebih rendah. `critical` hanya untuk
    layanan mati total, kehilangan/korupsi data, atau masalah keamanan/privacy
    yang aktif bisa dieksploitasi. Jangan menginflasi `critical`.
19. **Triase ulang dipicu setelah automation lain menanggapi atau ada aktivitas
    baru.** `agent-triage.yml` menjalankan agen triase di runner Actions saat
    issue dibuka atau disunting, saat komentar baru tiba, dan saat
    **`label-guard` mencabut** label yang dipasang orang dan tak memasang
    penggantinya sehingga issue kehilangan tipe/prioritas (#838) — pemilik triase
    dipanggil lewat `gh workflow run agent-triage.yml -f reason=relabel` di run
    yang sama, sebab pencabutannya
    memakai `GITHUB_TOKEN` otomatis dan GitHub tak memulai run untuk event yang
    dibuat token itu — saat **ada komentar baru** atau **body issue disunting**
    (sejak #1084 workflow-nya sendiri berlangganan `issue_comment.created` dan
    `issues.edited`, jadi balasan maintainer dijawab seketika, tak menunggu sweep
    per jam), dan saat **sinyal aktivitas** sebuah issue di luar cakupan berubah
    sejak checkpoint terakhir jembatan. Sinyalnya adalah hash dari body issue plus setiap
    komentar **bukan-armada** (penulis + `updated_at` + body) — jadi suntingan
    deskripsi, komentar baru, atau komentar yang disunting semuanya mengubah
    sinyal. Karena sinyalnya isi, bukan timestamp beresolusi detik, suntingan
    pelapor pada detik yang sama dengan tulisan checkpoint tetap tertangkap
    (perbandingan `<=`-detik lama menelannya). Komentar armada sendiri (bot dan
    GitHub Actions) tidak dihitung, sehingga balasan bot tak pernah memicu
    triase ulang dirinya — itu yang menutup loop. Issue `ready` dan `in-progress`
    **di luar cakupan** di setiap jalur (#1083): keduanya mengakhiri episode
    triase, jadi komentar atau suntingan baru tidak memulainya lagi; `blocked`
    sengaja **tidak** dikecualikan karena ia keadaan yang dipasang orang, bukan
    akhir episode. Satu-satunya jalan masuk kembali adalah sebutan
    `@cipansor-bot` oleh maintainer. Idempoten: satu putaran = satu
    dispatch (checkpoint per keadaan tipe+prioritas dalam jendela burst 300 dtk,
    dan satu checkpoint sweep per issue). Balasan maintainer **tidak**
    menembus plafon `MAX_INFLIGHT` — ia mengantre seperti kandidat lain, karena
    menembusnya membuat kolam sandbox tak stabil (keputusan pemilik
    2026-11-13). Checkpoint disimpan di **KV store
    otomasi**, bukan di komentar: penanda yang hanya berisi HTML tampil sebagai
    komentar **kosong**, memberi notifikasi ke setiap pelanggan issue dan
    meninggalkan cangkang tak terbaca (2026-11-11: 153 penanda). Jembatan tidak
    menulis komentar di jalur mana pun; penanda lama diadopsi ke store sekali
    lalu dihapus. Checkpoint ditulis setelah dispatch diterima (HTTP 2xx), jadi
    dispatch yang gagal diulang sweep berikutnya dan run-nya gagal keras. Issue
    lama yang ringkasannya ada di body tanpa checkpoint (ditriase sebelum
    jembatan ini ada) tetap disapu sekali, bukan dilewati selamanya. Sapuan
    memproses setiap kandidat tanpa membiarkan satu issue yang tak perlu
    dispatch menghentikannya, dan membaca sampai `SWEEP_PAGES` halaman (urut
    aktivitas terbaru) sementara `SWEEP_MAX` membatasi jumlah dispatch per run.
    Kandidat yang ditunda karena kolam penuh (`MAX_INFLIGHT`) ditemukan dari
    store, bukan hanya dari pencarian aktivitas: checkpoint `pending` ditulis
    ulang di tempat dan tidak menyentuh `updated_at` issue, sehingga bila
    urutannya hanya mengikuti aktivitas ia akan tenggelam di bawah jendela
    pencarian selagi aktivitas baru terus mengambil slot (kelaparan head-of-line,
    #872). Store menyimpan **waktu penundaan pertama**, dan sapuan memproses
    kandidat tertunda paling lama lebih dulu (FIFO), jadi penantian panjang
    selalu menang slot. Dua penjagaan menyertainya: sweep biasa **tidak**
    menghapus checkpoint `pending` milik issue `ready` (ia di luar lingkup sweep
    dan justru milik `--recover-ready`, yang berjalan sesudahnya), dan kegagalan
    baca KV di jalur label tidak menulis ulang `at` (checkpoint dibiarkan, agar
    posisi antrean tak tergeser oleh gangguan sesaat). Bila baca itu gagal
    **dan** belum ada checkpoint `pending` — mis. issue sudah `ready` — penundaan
    disimpan di kunci terpisah `triage-retry-<n>` yang dikuras kedua jalur
    pemulihan, jadi label tetap ditriase dan tidak hilang. Kuras itu **tidak**
    membuang retry selama checkpoint masih menyebut sebuah run (in-flight, atau
    selesai tapi belum difinalkan): sinyal checkpoint hanya menghitung isi body
    dan komentar, **tidak** label, jadi run yang didispatch sebelum label masuk
    tidak membuktikan label itu sudah ditinjau — retry dibiarkan sampai run itu
    keluar, lalu dilipat menjadi `pending` dan didispatch.
20. **Dinding jam setiap automation adalah 1800 detik — platform tidak
    menerima lebih.** Sebuah run yang melewati `timeout`-nya mati sebagai
    `execution/timeout`, bukan karena tugasnya salah. Batas itu bukan pilihan
    gaya: API menolak `timeout` di atas **1800** dengan
    `422 timeout must not exceed 1800 seconds` (terverifikasi 2026-10-18).
    Karena itu **setiap** automation diset tepat `1800`, bukan angka yang lebih
    kecil: yang lebih kecil tidak menghemat apa pun dan hanya memindahkan
    kematian ke run yang tugasnya jujur (lima automation pernah dijeda otomatis
    platform setelah lima `execution/timeout` beruntun — `Triase bug` dan
    `Triase issue` dengan `timeout=900` mati 50/16 kali). Pemeriksa manual memeriksa satu hal ini:
    setiap automation ber-`timeout` < 1800 adalah cacat `config` yang
    dilaporkan, dan `scripts/deploy-sdlc-agents.py` menegakkan angka itu saat
    prompt di-deploy. Plafon hanya membatasi **kapan** sebuah run dibunuh,
    bukan **kapan ia berhenti**: sebuah tugas yang menjelajah tanpa batas tetap
    mati di dinding (2026-10-18: `Pengawas armada` — kini dipensiunkan — mati 1800 detik delapan run
    beruntun, tanpa satu pun laporan), jadi setiap automation semacam itu juga
    membawa anggaran kerja sendiri. Kegagalan yang **bukan** dinding jam tetap
    ditangani seperti biasa: `environment_unavailable` (burst dispatch) oleh
    antrean `MAX_INFLIGHT` di `issue-triage-bridge.sh`. Retry infra otomatis
    (`automation-retry.yml`) dihapus 2026-11-11: run yang mati infra dijalankan
    ulang manual dari OpenHands Cloud.
21. **Deskripsi PR tidak ditanggapi otomatis.** Tidak ada pemicu
    `pull_request.edited`; gerbang tinjau yang sudah ada membaca deskripsi PR,
    issue tertaut, seluruh diff, dan semua komentar. Sebuah pemicu edit akan
    bertabrakan dengan `basmalah.yml` yang mem-PATCH body sebagai
    `github-actions[bot]`.

### Alur ujung ke ujung

```mermaid
flowchart TD
  classDef cloud fill:#e8f0fe,stroke:#4285f4,color:#111;
  classDef gh fill:#fff4e5,stroke:#f59e0b,color:#111;
  classDef human fill:#e9f7ef,stroke:#27ae60,color:#111;

  IN(["laporan: manusia · Pemburu bug · Pemindai standar · Pemindai celah uji"]) --> TR["Triase issue: tipe · prioritas · duplikat · kesiapan · reproduksi bug (satu komentar)"]:::cloud
  IN -. "kerentanan (Pemburu bug)" .-> ADV["advisory privat (adminypc)"]:::human
  TR -- question --> CL["Triase issue (balasan pelapor & maintainer)"]:::cloud --> TR
  TR -- decision --> DEC["riset + pilihan ganda"]:::cloud --> MD{"maintainer memilih"}:::human --> TR
  TR -- ready --> IMP["Tiket jadi PR (cron harian, terlama dulu, ≤ 3 PR)"]:::cloud
  IMP --> CI["CI + E2E"]:::gh --> LC{"pr-lifecycle: hijau + ready?"}:::gh
  LC -- ya --> GT["Gerbang tinjau PR"]:::cloud
  GT -- "minta perubahan (≤ 3 putaran)" --> IMP
  GT -- "sengketa / putaran habis" --> MD
  GT -- approve --> UPD["perbarui cabang bila tertinggal main, CI ulang"]:::gh --> MG(["auto-merge squash"])
  MG --> STG["deploy-staging"]:::gh
  MG -. "CI/E2E gagal/dibatalkan di main" .-> BR["main-failure-bridge.yml → satu issue"]:::gh
  REL["maintainer push tag vX.Y.Z (setelah k6 smoke manual)"]:::human --> PRD["deploy-production: gerbang release-gate.sh lalu deploy"]:::gh
```

| #   | Tahap        | Pemicu                                                                                                                              | Pemilik                                                                                    | Keluaran                                                                                                                                                                                                           | Lanjut bila                                                                                 |
| --- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| 1   | Laporan      | manusia, atau temuan automation berkala                                                                                             | pelapor                                                                                    | issue sesuai templat; temuan kerentanan → draf advisory privat                                                                                                                                                     | issue terbuka                                                                               |
| 2   | Triase       | `issues.opened`                                                                                                                     | `Triase issue` (mereproduksi bug lebih dulu — `Reproduksi bug` dilebur)                    | belum final → **satu komentar** (tipe, prioritas berbukti, duplikat, kesiapan, hasil reproduksi); final (`ready`) → ringkasan di **body** issue, tanpa komentar                                                    | label `ready` / `question` / `decision` / `duplicate`                                       |
| 3   | Klarifikasi  | balasan pada issue `question`, label bot, atau aktivitas baru (jembatan triase)                                                     | `Triase issue` (balasan pelapor **dan** maintainer; `Penjernih issue` + `Diskusi` dilebur) | komentar penilaian ulang; body issue diperbarui hanya saat `ready`                                                                                                                                                 | `ready`                                                                                     |
| 4   | Keputusan    | label `decision`                                                                                                                    | agen riset → maintainer                                                                    | riset bersumber + pilihan ganda; maintainer memilih                                                                                                                                                                | keputusan tercatat di `.claude/memory/decisions/`, lalu `ready`                             |
| 5   | Implementasi | cron harian `Tiket jadi PR`: memindai antrean `ready` **terlama dulu**, membuka ≤ 3 PR per run                                      | `Tiket jadi PR`                                                                            | PR draf dengan templat, uji, bukti, `Fixes #n`                                                                                                                                                                     | daftar periksa penulis lengkap → ready for review                                           |
| 6   | CI           | push                                                                                                                                | Actions                                                                                    | Build, Lint, Tests, Security, E2E                                                                                                                                                                                  | semua hijau                                                                                 |
| 7   | Tinjauan     | `pr-lifecycle.sh` (hijau + ready; `workflow_run` atau `ready_for_review`), otomatis untuk **setiap head hijau yang belum ditinjau** | `Gerbang tinjau PR`                                                                        | satu review per head, dengan blok `suggestion`; payload kosong → gerbang memilih sendiri satu PR yang `requested_reviewers` memuat `cipansor-bot` dan head-nya belum ditinjau, tiebreak **head paling baru hijau** | approve                                                                                     |
| 8   | Perbaikan    | review minta perubahan                                                                                                              | `Tiket jadi PR`                                                                            | ikuti atau tolak dengan alasan; ≤ 3 putaran                                                                                                                                                                        | head baru hijau → tahap 7 otomatis (gerbang meninjau setiap head hijau yang belum ditinjau) |
| 9   | Merge        | approve + check hijau + cabang mutakhir                                                                                             | Actions (auto-merge)                                                                       | squash ke `main`                                                                                                                                                                                                   | —                                                                                           |
| 10  | Staging      | E2E hijau di `main`                                                                                                                 | `deploy-staging`                                                                           | staging menyajikan SHA itu                                                                                                                                                                                         | —                                                                                           |
| 11  | Calon rilis  | manual: k6 smoke dijalankan terhadap staging, lalu tag `vX.Y.Z` di-push                                                             | maintainer                                                                                 | tag rilis pada commit yang sudah diverifikasi staging                                                                                                                                                              | tag ter-push                                                                                |
| 12  | Produksi     | push tag `vX.Y.Z`                                                                                                                   | `deploy-production` (gerbang `release-gate.sh`)                                            | produksi menyajikan SHA itu; langkah data pasca-rilis masing-masing dengan persetujuan                                                                                                                             | —                                                                                           |
| 13  | Operasi      | CI/E2E gagal atau dibatalkan di `main`; Health check / availability test                                                                            | `main-failure-bridge.yml`; platform                                                        | satu issue per workflow (deterministik, tanpa LLM)                                                                                                                                                                 | —                                                                                           |
| 14  | Pengawasan   | manual                                                                                                                              | OpenHands Cloud (riwayat run) + pemeriksa Actions                                          | kesehatan, pemakaian, kegagalan diam                                                                                                                                                                               | —                                                                                           |

### Gerbang manusia — hanya empat

1. **Keputusan pemilik** (tahap 4): bot tidak pernah memilih.
2. **Rilis produksi** (tahap 12): setiap rilis meminta persetujuan baru.
3. **Tindakan merusak atau menulis data produksi**: loader data, reset sandi
   massal, migrasi yang menghapus. Masing-masing disetujui sendiri, termasuk
   bila tercantum di daftar periksa rilis.
4. **Sengketa saran bot** (invarian 7): bila penulis dan gerbang tidak
   sepakat, atau putaran review habis.

Di luar keempat titik itu, alur berjalan tanpa menunggu manusia.

### Selama publik vs sesudah privat

Dua fitur GitHub yang paling cocok di sini hanya tersedia untuk repositori
publik pada paket Team. Desainnya memakai mekanisme yang tetap berjalan sesudah
repositori privat:

| Kebutuhan                                      | Selama publik                                      | Sesudah privat (Team) | Dipakai di sini                                                                                                                                                                                                                                                           |
| ---------------------------------------------- | -------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Persetujuan rilis produksi                     | _required reviewers_ pada environment `production` | tidak tersedia        | **tag `vX.Y.Z`** (dipush maintainer) — memicu `deploy-production.yml`; environment `production` tetap menjadi gerbang identitas OIDC-nya. Lebih ringkas daripada label pada issue: satu artefak yang sama menyatakan rilis **dan** memicunya. Bisa dipakai di kedua fase. |
| Uji gabungan PR yang bertumpuk (aturan emas 9) | _merge queue_                                      | tidak tersedia        | **ruleset `strict` (cabang harus mutakhir)** + job Actions yang memperbarui cabang PR ber-auto-merge saat `main` bergerak. Bisa dipakai di kedua fase.                                                                                                                    |
| Kuota menit Actions                            | gratis                                             | 3.000 menit/bulan     | event dulu (invarian 1); laporan pemakaian mingguan (invarian 13)                                                                                                                                                                                                         |

### Kegagalan dan penanganannya

| Kegagalan                                                                                                                   | Deteksi                                                               | Tindakan                                                                                                                                                                                             |
| --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CI/E2E merah di `main`                                                                                                      | `main-failure-bridge.yml`                                             | satu issue per workflow (deterministik); maintainer membaca penyebab dari run page                                                                                                                   |
| Gerbang tinjau tidak menjawab, atau run automation mati infrastruktur (timeout, sandbox tidak tersedia, 502, proxy LLM 503) | **manual**: riwayat run di OpenHands Cloud, tab Actions untuk gerbang | jalankan ulang run yang gagal dari OpenHands Cloud. Deteksi otomatis (`gate-watch.yml`, `automation-retry.yml`) dihapus 2026-11-11 atas keputusan pemilik — tab Actions dan email GitHub sudah cukup |
| Deploy gagal, macet, atau commit salah                                                                                      | **manual**: tab Actions `Deploy staging` / `Deploy production`        | jalankan ulang atau perbaiki; email notifikasi GitHub sudah ada. `deploy-watch.yml` dihapus 2026-11-11 (pemilik mengawasi langsung)                                                                  |
| Situs menurun tanpa deploy                                                                                                  | Health check App Service + availability test                          | alert dari platform                                                                                                                                                                                  |
| Anggaran terlampaui                                                                                                         | laporan pemakaian                                                     | automation berhenti; maintainer memutuskan                                                                                                                                                           |
| Bot memicu dirinya sendiri                                                                                                  | guard penulis komentar pada setiap pemicu komentar                    | — (pencegahan)                                                                                                                                                                                       |
| Issue mandek sebelum `ready` (pemilik label tak pernah dipanggil ulang, atau runnya mati) | `agent-triage.yml` (pemicu issue/komentar) — tidak ada sweep per jam lagi | **otomatis**: `agent-triage.yml` men-triase setiap aktivitas non-armada pada issue terbuka yang belum `ready`/`in-progress`; run yang mati infrastruktur di-retry ke **issue yang sama** (checkpoint menyimpan nomor issue), dibatasi `ATTEMPT_MAX=3` (hitungan = field `attempt` di checkpoint) lalu dilaporkan `::warning::` — sisa ke maintainer. Batas itu memfinalkan **hanya slot run utama**; slot label/konflik yang tertunda tetap diproses, jadi label tak tertinggal salah. Sasaran dispatch manual deterministik: jembatan menulis `triage-target-<n>` + `dispatch_id`, lalu setelah `POST` memberi run id menulis mapping `triage-run-<run_id>`; runner (`main.py` di tarball) yang memegang `OPENHANDS_API_KEY` menunggu mapping run-nya sendiri, mengklaim target itu atomik dengan `if_version`, dan menambahkan blok `## Dispatch Target`; agent tidak membaca KV dan **fail closed** bila mapping/target/payload tidak ada. Klaim ditandai `completed_at` dengan CAS setelah percakapan (fallback TTL 1800 dtk), bukan dihapus; jembatan memverifikasi issue checkpoint memuat penanda triase dan me-retry run yang salah sasaran, dibatasi `ATTEMPT_MAX`. |

> **Catatan 2026-12-31.** Bagian di bawah ini mencatat cara kerja **era Cloud**
> (target per-run di KV, klaim `if_version`, `OPENHANDS_API_KEY` di runner
> tarball). Jalur itu sudah tidak berjalan: triase kini di `agent-triage.yml`
> dan tidak ada proses yang membaca KV automation lagi. Bagian ini disimpan
> sebagai riwayat keputusan, bukan panduan operasi.

**Target per-run, anti-loop, dan verifikasi deploy (2026-12-01).** `POST /dispatch`
tidak punya request body, jadi nomor issue di body dispatch tidak sampai ke run.
Jembatan menulis target eksplisit ke KV `triage-target-<n>` bersama `dispatch_id`
sebelum dispatch, lalu mapping `triage-run-<run_id>` setelah respons `POST`.
Runner automation (`main.py` di tarball, tempat `OPENHANDS_API_KEY` hidup)
menunggu mapping milik run-nya sendiri dan mengklaim target itu secara atomik
dengan `if_version` (eligibilitas diperiksa lagi tepat sebelum CAS), lalu
menambahkan blok `## Dispatch Target` ke prompt sebelum agent dijalankan; agent sandbox tidak menerima kunci itu dan **tidak** boleh menebak
bila blok target maupun payload native tidak ada (fail closed). Klaim ditandai `completed_at`
runner setelah percakapan selesai dengan `if_version` (generasi target baru
tidak tersentuh); TTL 1800 detik menjadi jaring pengaman bila runner mati. Prompt SDLC 15 juga memeriksa ulang sebelum menulis agar dua run
yang sempat tumpang tindih tidak menulis triase kedua. Jalur label, komentar,
suntingan, dan sweep melewati dispatch bila issue itu sudah punya run
`RUNNING`/`PENDING`; prompt SDLC 15 mencatat koreksi labelnya di
`triage-gate-<n>` agar label bot sendiri tidak memicu triase ulang (best-effort:
bila `$OPENHANDS_API_KEY` tidak tersedia di run, penjaga jembatan yang menahan).

**Runbook target triase (#1199).** Bila sebuah issue tidak mendapat jawaban,
periksa `triage-target-<n>` di KV: nilai harus memuat `issue`, `dispatch_id`,
`at`, dan (bila sudah diklaim) `claimed_by`/`claimed_at`/`claimed_run_id`; bila
sudah selesai ada `completed_at`/`completed_by`. Periksa juga mapping
`triage-run-<run_id>`: nilai `target_key` harus menunjuk target dengan issue dan
`dispatch_id` yang sama. Runner yang memegang `OPENHANDS_API_KEY` mengklaim
target dari mapping run-nya dan menulis blok `## Dispatch Target`; agent tidak
boleh membaca KV sendiri. Klaim berumur lebih dari 1800 detik boleh diambil
alih; target selesai tetap disimpan sebagai `completed_at` (tidak dihapus) agar
rilis run lama tidak menghapus target generasi baru; rilis bersifat best-effort
(timeout KV tidak menggagalkan triase yang sudah terbit). Daftar target dibaca
dengan `limit`/`offset`; setelah percakapan, runner memindai maksimal 25 key
per run dari kursor `triage-prune-cursor` dan menandai target lebih tua dari
7200 detik dengan `expired_at` (CAS), sehingga awalan key yang selesai tidak
membuat target berikutnya kelaparan. Umur dihitung saat rilis, bukan saat
klaim; target yang `at`-nya lebih baru dari klaim dilewati agar generasi
pengganti aman. Kegagalan transport menghentikan pemindaian seketika (tidak
mencoba timeout 30 detik untuk setiap key). Untuk jawaban ganda, bandingkan `dispatch_id` di log jembatan dengan
`claimed_run_id` + issue di log runner, lalu periksa apakah jawaban triase kedua
ditulis setelah jawaban pertama; prompt memeriksa ulang sebelum menulis, jadi
kasus ini harusnya berhenti sebagai `sudah dijawab`. Untuk target mismatch,
jangan menutup issue target: biarkan target kedaluwarsa/mapping baru dibuat
sweep, lalu jalankan ulang run yang gagal. Keputusan arsitektur: klaim dilakukan
di runner karena hanya proses itu yang memegang `OPENHANDS_API_KEY`; inferensi
GitHub di sandbox agent dihapus agar tiga run serentak tidak memilih issue yang
sama.

**Triase ganda `issues.opened` (#1195).** Trigger native automation memulai run
pertama tanpa checkpoint jembatan, sehingga sweep per jam bisa men-dispatch run
kedua untuk issue yang sama sebelum run pertama berkomentar. Workflow jembatan
kini ikut `issues.opened` dan menulis penanda `triage-native-<n>`; sweep, jalur
label, dan jalur komentar/suntingan menunggu selama penanda masih segar
(`NATIVE_GRACE`, default 900 dtk), dan penanda dihapus begitu komentar triase
`<!-- sdlc:triase -->` tiba. Mention maintainer tetap melewati penanda.

Karena `DEPLOY=true` manual, `scripts/verify-fleet-prompts.py` membaca balik
prompt live dan gagal bila penanda wajib hilang **atau** bila prompt live tidak
sama byte-per-byte dengan keluaran `scripts/deploy-sdlc-agents.py` (drift dua
arah: repo tertinggal maupun live lebih baru); dulu workflow
`fleet-source-bootstrap` menjalankannya, dan workflow itu ikut dihapus ketika
armada pindah ke runner Actions. Perbaikan jangka panjang tetap
`POST /dispatch` yang menerima body target (permintaan platform).

### Selisih dari keadaan sekarang

Daftar ini yang perlu disesuaikan. Setiap butir menjadi issue tersendiri;
Pemeriksa manual menandai butir yang sudah selesai.

1. **Triase ganda — SELESAI (2026-11-09).** Issue baru dulu mendapat dua
   sampai tiga komentar triase dari automation berbeda. Kini hanya satu
   pemilik: `Estimasi usaha` (SDLC 02) dan `Triase bug` (SDLC 01) sama-sama
   dilebur ke `Triase issue` (SDLC 15), yang menulis satu komentar berisi
   tipe, prioritas (berbukti), keparahan dan sebab, area, kesiapan, dan
   duplikat. Langkah estimasi usaha dihapus 2026-11-11 — pekerjaannya
   dikerjakan AI, jadi ukuran XS–XL dan kalibrasi hanya menambah baris yang
   dibaca tanpa mengubah keputusan. Kedua automation lama dinonaktifkan;
   jembatan triase (`issue-triage-bridge.sh`) kini mengarah ke SDLC 15. Ini
   menutup #848 (invarian 3–4).
2. **Gerbang tinjau diam.** Gerbang pernah tidak menjawab sebelas jam tanpa
   ada yang tahu, lalu sehari penuh pada lima PR (2026-10-10). Pemeriksa
   Actions-nya dulu `gate-watch.yml` (#776, dihapus 2026-11-11); butir ini selesai begitu PR-nya
   masuk. Retry-nya kini terukur: run gerbang yang mati infrastruktur,
   tercatat hilang dari riwayat, atau selesai tanpa menulis review di-dispatch
   ulang sampai 3 kali per head, dan hanya selama run yang di-dispatch untuk
   head itu tidak sedang berjalan. Skrip mencatat run id yang ia dispatch di
   penanda komentar head itu dan membaca status id itu kembali dari listing
   run (ditelusuri `limit`/`offset` sampai id ditemukan, jadi run yang
   tergeser ke halaman berikutnya tidak salah disebut hilang) — API runs tidak
   punya endpoint per-run id, dan tanpa pencatatan ini run terbaru milik PR
   lain bisa salah menahan atau salah memicu retry.
3. **Cron yang bertentangan dengan keputusan — selesai 2026-11-09.** `Penjaga
issue` dan `Uji beban` dimatikan; k6 berjalan lewat `load-tests.yml` sebelum
   rilis. Penutupan berdasarkan umur **dihidupkan kembali sebagai GitHub Action**
   (`.github/workflows/stale-sweep.yml` + `.github/scripts/stale-sweep.sh`),
   timer sama: `question` 8+7, lain-lain 90+14. Ia
   deterministik, jadi tidak memakai sandbox — akar masalah automation LLM yang
   mati lima kali beruntun lalu dijeda platform.
4. **Persetujuan rilis — selesai 2026-11-09.** Rilis kini tag `vX.Y.Z` yang
   dipush maintainer, bukan label pada issue: tidak ada label `rilis-disetujui`
   yang pernah ada di repo, dan tag memicu deploy sekaligus menyatakan
   persetujuannya.
5. **Temuan keamanan.** Kini ditulis netral di issue publik. Pindahkan ke
   advisory privat.
6. **Aturan emas 9.** Kini manual. Nyalakan ruleset `strict` dan job
   pembaruan cabang.
7. **WIP dan batas putaran.** Belum ada. Tambahkan pada `Tiket jadi PR` dan
   `Gerbang tinjau PR`.
8. **Laporan pemakaian.** Belum ada. Diperiksa manual di OpenHands Cloud.
9. **Dinding jam seragam, dan anggaran kerja untuk yang panjang.** Lima
   automation pernah dijeda otomatis platform (lima `execution/timeout`
   beruntun): `Triase bug` dan `Triase issue` diset `timeout=900`, `Pengawas armada` (dipensiunkan) `1500`, padahal
   tugasnya ~1000–2000 detik dan platform menerima sampai **1800**. Selesai
   2026-10-18: seluruh armada diset `1800`, dan
   `scripts/deploy-sdlc-agents.py` menegakkan angka itu saat prompt di-deploy
   (invarian 20). **Menaikkan plafon saja tidak cukup** untuk tugas yang
   menjelajah tanpa batas: `Pengawas armada` (dipensiunkan 2026-11-11) tetap mati 1800 detik setelahnya,
   delapan run beruntun tanpa satu pun laporan terkirim, karena membaca riwayat
   run setiap automation satu per satu memakan seluruh anggaran. Ia kini membawa
   **anggaran kerja** sendiri (daftar sekali, tiap automation satu bacaan,
   berhenti mengumpulkan pada ~20 panggilan API dan menulis laporan dari yang
   ada) — pola yang sama dengan `Gerbang tinjau PR`.

   **Diperluas ke seluruh armada 2026-10-20.** Dinding jam adalah kegagalan
   armada yang dominan, dan ia bukan tugas yang salah: 128 dari 253 run FAILED
   mati pada ≥1780 detik dengan `current_phase` "Agent is working on the task" —
   agen masih bekerja ketika plafon menabraknya. Bukti bahwa anggaran kerjanya
   yang bekerja, bukan plafonnya: `Gerbang tinjau PR` membawa anggaran dan
   mencatat **0** kematian dinding setelahnya, sedangkan `Triase bug` tidak
   membawa dan mencatat **23** pada jendela yang sama. Karena plafon tidak bisa
   dinaikkan, `scripts/deploy-sdlc-agents.py` kini menyisipkan satu anggaran
   jam pasir (`ANGGARAN WAKTU — JAM PASIR`) ke **setiap** prompt yang belum
   membawa anggaran sendiri. Anggarannya **berbasis detik** — baca jam
   (`date -u +%s`), sisakan ~300 detik untuk menulis, berhenti mengumpulkan pada
   ~1200–1500 detik — dengan jumlah perintah (10/25/35) sebagai penjaga
   sekunder, karena 10 perintah berat (`pnpm install` ~140 detik) bisa menabrak
   plafon jauh sebelum jumlahnya tercapai (#907).
   `conversation_id` **bukan** penanda sandbox dan tidak boleh dipakai untuk
   mengklasifikasi kegagalan: ia null pada hampir setiap run yang mati di
   dinding (234 dari 253 run FAILED tetap punya `sandbox_id`). Klasifikasi
   `Pengawas armada` (dipensiunkan) memakai `error_detail` + **tenggat run itu sendiri**
   (`completed_at >= timeout_at`), bukan ambang durasi tetap: riwayat memuat era
   `timeout=900` yang matinya ~1000 detik, dan ambang 1780 detik salah
   mengkelaskannya. Dua koreksi lain pada `Pengawas armada` (2026-10-20, sejak itu dipensiunkan):
   endpoint-nya adalah **akar API** (`GET /api/automation/v1`, `GET
/api/automation/v1/{id}/runs?limit=5`) seperti
   `.github/scripts/automation-retry.sh` (dihapus 2026-11-11) — `/automations` menjawab `422` dan
   `/automations/{id}/runs` menjawab `404`, jadi watchdog yang memakai bentuk
   itu tidak membaca apa pun; dan riwayat run diperiksa **berotasi**
   (`start = hari-ke-%j % jumlah automation`, melingkar) karena daftar
   automation lebih panjang daripada anggaran ~19 bacaan run — tanpa rotasi ekor daftar
   tak pernah diperiksa. Konfigurasi seluruh daftar (enabled, timeout, guard,
   tabrakan cron) tetap disapu penuh setiap hari tanpa satu pun panggilan run.
   **Kelas kelima (`wall-short`).** Sebuah run ber-`error_detail` "command
   timed out or was killed" yang mati **sebelum** tenggatnya sendiri
   (`completed_at < timeout_at`) bukan `wall`: run-nya tidak menabrak plafon,
   perintahnya yang menggantung (atau tenggat run berubah di tengah jalan).
   `wall-short` dilaporkan terpisah, karena saran `wall` — menambah anggaran —
   justru salah untuk satu perintah yang menggantung. Dengan kelas ini setiap
   run "command timed out" punya kelas; tak ada yang jatuh tanpa kelas.
   **Prompt terpotong ditolak, bukan ditambal.** Sebuah prompt tanpa penanda
   `PERILAKU SASARAN` telah kehilangan ekornya. Untuk automation ber-ekor
   terkelola (`TAILS`) kerugiannya tak berbahaya — ekornya (instruksi tugas)
   dipasang ulang dari skrip, jadi automation itu dibangun utuh. Untuk yang
   **tanpa** ekor terkelola, ekor itu adalah instruksi tugasnya sendiri dan
   hilang: menempelkan anggaran ke kepala yang tersisa hanya mengirim prompt
   yang tak bisa menjalankan tugasnya. Karena itu `new_prompt` **menolak**
   (`TruncatedPromptError`) alih-alih mengirimnya, dan menyebut satu-satunya
   basis yang memulihkannya — `ORIGINALS=<json>` (prompt asli sebelum
   terpotong). Satu automation yang ditolak tidak menghentikan deploy 23
   lainnya; skrip keluar dengan kode 2 dan mencetak daftar yang ditolak.
   **Perbaikan config tetap ditegakkan walau prompt ditolak:** `timeout` (dinding
   jam 1800 detik) dan guard trigger tidak bergantung pada isi prompt, jadi
   keduanya diterapkan lebih dulu — automation yang promptnya ditolak tetap
   dinaikkan ke `timeout=1800`, hanya prompt-nya yang ditahan.

### Instruksi pelaksanaan

Untuk setiap automation, terutama OpenHands: **ikuti bagian ini.** Bila
prompt atau jadwal sebuah automation berbeda dari desain target, yang benar
adalah desain target. Ubah automation-nya, bukan dokumen ini. Dokumen ini
hanya berubah lewat PR yang disetujui maintainer.

**Rilis produksi, langkah demi langkah** (keputusan 2026-10-10; pemicu tag
2026-11-09):

1. Maintainer memutuskan kapan rilis. Tidak ada lagi kandidat mingguan:
   `Pembuat catatan rilis` (SDLC 13) dipensiunkan karena tag `-rc`-nya tidak
   dikonsumsi apa pun dan nomornya berhenti menandai kode terverifikasi.
2. Ia menjalankan k6 smoke terhadap staging untuk SHA yang akan dirilis
   (`load-tests.yml`, Actions → Run workflow). Ini prasyarat, bukan formalitas:
   gerbang menolak rilis tanpa run k6 hijau pada SHA itu. Target run itu
   (`url`) harus staging — input `url` bebas, jadi run hijau terhadap host lain
   tidak membuktikan staging diuji; gerbang membaca judul run (`run-name`) dan
   memastikannya menyebut staging.
3. Ia menulis catatan rilis di body Release dan memotong tag **resmi**:

   > ```
   > git tag v0.2.0 <sha>
   > git push origin v0.2.0
   > ```

   Tag wajib berbentuk `vX.Y.Z` — tanpa `-rc`, tanpa sufiks. Tag itu adalah
   pernyataan "commit ini, sudah diverifikasi staging, adalah rilis", sekaligus
   yang memicu deploy. Tidak ada berkas CHANGELOG di repositori.

4. Push tag memicu `deploy-production.yml`. Job pertamanya, `gate`, memeriksa
   fakta secara mekanis (`.github/scripts/release-gate.sh`): pendorong tag
   ber-permission admin (akses tulis saja cukup untuk mendorong tag `v*`),
   tag berbentuk `vX.Y.Z` dan tidak bersufiks, commit tag ada di `main`, SHA 40
   heksadesimal, staging **sedang menyajikan** SHA itu, dan ada run
   `load-tests.yml` hijau untuk SHA itu **yang targetnya staging**. Job `deploy` menunggu gerbang
   (`needs: gate`), jadi rilis yang faktanya belum lengkap tidak bisa lewat —
   termasuk rilis yang melewatkan k6, atau yang k6-nya dijalankan ke host lain.
   Gerbang **tidak** memutuskan apakah rilis harus terjadi; itu keputusan
   maintainer di langkah 1–3.
5. `deploy` mengambil cadangan, menjalankan pra-cek migrasi, men-deploy, dan
   menunggu `/healthz` produksi menyajikan SHA itu. Dulu `deploy-watch.yml` membuka
   issue bila ada yang gagal. Tidak ada rollback otomatis.
6. Langkah data pasca-rilis (loader, reset sandi massal) **tidak** ikut
   otomatis. Masing-masing menunggu persetujuannya sendiri (gerbang manusia 3).
7. **Rollback** — `workflow_dispatch` dipertahankan **hanya** untuk ini:
   dispatch `deploy-production.yml` dengan SHA rilis sebelumnya. Gerbang berjalan
   dalam mode `rollback`, yang melewatkan cek staging dan k6 dengan sengaja:
   target rollback menurut definisinya adalah commit yang sudah tidak disajikan
   staging. Dua syarat tetap ada: SHA itu harus commit yang pernah ada di
   `main`, supaya dispatch tidak bisa mengarahkan produksi ke kode yang tak
   pernah disetujui rilis mana pun, dan pelakunya harus ber-permission admin —
   sama seperti jalur tag, sebab `workflow_dispatch` hanya menuntut akses tulis,
   dan rollback mengubah apa yang dijalankan produksi. `deploy` juga tetap
   menolak SHA yang image-nya tak pernah dibangun.
   Migrasi bersifat maju-saja; rollback yang mengubah skema dipulihkan dari
   cadangan langkah 5.

**Urutan pekerjaan** (satu issue per butir, lalu PR sesuai templat; tiap
butir mengikuti aturan emas di `AGENTS.md`):

1. ~~**Maintainer** mematikan cron cloud `Penjaga issue` dan `Uji beban` di
   `app.all-hands.dev`.~~ **SELESAI 2026-11-09**: keduanya sudah nonaktif —
   `Penjaga issue` (SDLC 21) diport ke `stale-sweep.yml`, `Uji beban` (SDLC 11)
   pindah ke `load-tests.yml`.
2. **Pengawas gerbang tinjau** — **dihapus 2026-11-11**. PR yang gerbangnya diam
   diperiksa manual dari riwayat run OpenHands Cloud, dan dispatch ulang
   dijalankan dari sana.
3. **Triase satu pemilik** — SELESAI (2026-11-09): hanya `Triase issue` yang
   menulis triase dan label, dalam satu komentar yang diperbarui (estimasi
   usaha dihapus 2026-11-11).
   `Estimasi usaha` (SDLC 02) dan `Triase bug` (SDLC 01) sama-sama dilebur ke
   sini; kedua automation lamanya dinonaktifkan. Balasan pelapor pada issue
   `question` juga kini ditangani `Triase issue`: `Penjernih issue` (SDLC 16)
   dipensiunkan 2026-11-12 (opsi (a) dari #1056) karena jembatan triase sudah
   menyapu issue `question`, sehingga satu balasan pelapor membangunkan dua agen
   — cacat yang sama dengan yang memensiunkan `Diskusi`. Jembatan triase
   mengarah ke SDLC 15.
4. **Pembaruan cabang otomatis** (Actions): saat `main` bergerak, cabang PR
   yang ber-auto-merge dan tertinggal diperbarui lewat API, sehingga CI
   berjalan ulang di atas `main` terbaru. **Sesudah** job ini ada di `main`,
   ruleset `main` dinyalakan `strict` (cabang harus mutakhir). Mengubah
   ruleset adalah tindakan admin; maintainer melakukannya atau mengizinkannya.
5. **Rilis lewat tag** — SELESAI (2026-11-09): rilis adalah tag `vX.Y.Z` yang
   dipush maintainer, bukan label pada issue rilis mingguan. `deploy-production.yml`
   dan `docs/deploy-azure.md` → "How a change is released" sudah ditulis ulang
   sesuai alur itu. Dua prasyarat lingkungan yang hanya bisa diubah maintainer
   (admin) dan **wajib ada sebelum rilis tag pertama**, karena tanpa keduanya
   deploy produksi tidak akan berjalan:
   a. environment `production` di repo hanya mengizinkan ref `main`
   (`deployment-branch-policies`), sedangkan deploy kini dipicu tag `v*`.
   Tambahkan pola tag `v*` ke kebijakan cabang environment itu, atau rilis
   pertama akan tertahan di job `deploy` (butuh persetujuan environment).
   b. belum ada baseline k6 tersimpan (`tests/load/baselines/` tidak ada), jadi
   run `load-tests.yml` keluar dengan kode `3` ("no baseline recorded") dan
   **tidak pernah hijau**. Rekam baseline staging dari GitHub runner
   (`load-tests.yml`, centang _record_baseline_) lalu commit artefaknya
   lewat PR — kalau tidak, gerbang rilis menolak setiap rilis.
6. **Temuan keamanan ke advisory privat**: _private vulnerability reporting_
   menyala, `SECURITY.md` menjelaskan cara melapor, dan `Pemburu bug` serta
   `Pemindai standar` membuka draf advisory, bukan issue, untuk temuan
   kerentanan. `Triase issue` merutekan kerentanan yang masuk lewat laporan
   manusia ke jalur advisory yang sama; `Pemindai celah uji` tidak termasuk —
   tugasnya menandai perilaku yang belum diuji, bukan mencari kerentanan.
7. **WIP ≤ 3 dan ≤ 3 putaran review** pada `Tiket jadi PR` dan
   `Gerbang tinjau PR`.
8. **Laporan pemakaian mingguan** (manual, OpenHands Cloud): menit Actions dan
   token per automation, dibanding anggarannya.

**Setiap kali membuat atau mengubah automation yang dipicu komentar**
(`issue_comment.created`), sebelum menyalakannya: pastikan filternya memuat
`comment.user.login != 'cipansor-bot' && comment.user.type != 'Bot'`, lalu
uji dengan satu komentar contoh dari `cipansor-bot` (tanpa footer). Komentar itu
**tidak boleh** memicunya. Ini satu-satunya titik yang mencegah loop #680.
Pemeriksaan berkala datang sesudah anggarannya habis, jadi tidak dipasang
(`.claude/memory/decisions/otomasi-armada.md` butir 8).

## Menyeluruh

```mermaid
flowchart TB
  classDef cloud fill:#e8f0fe,stroke:#4285f4,color:#111;
  classDef gh fill:#fff4e5,stroke:#f59e0b,color:#111;
  classDef human fill:#e9f7ef,stroke:#27ae60,color:#111;

  subgraph ISSUE["1 · Issue"]
    I([Issue dibuka]) --> C3["Triase issue — tipe + keparahan + label, satu komentar"]:::cloud
    C3 --> D{"Cukup jelas?"}
    D -- ya --> R(["ready"])
    D -- tidak --> NI(["question"])
    NI --> C16["Triase issue (balasan pelapor, Penjernih dilebur)"]:::cloud --> D
    PM(["maintainer membalas"]) --> C15["Triase issue (Diskusi + Penjernih dilebur)"]:::cloud --> D
    C3 -. "laporan bug" .-> BUG(["reproduksi + bukti di issue (tanpa PR); Reproduksi bug dilebur"]):::cloud
  end

  subgraph PRL["2 · Pull request"]
    R --> C6["Tiket jadi PR (dimatikan sementara 2026-11-12)"]:::cloud --> DPR([Draft PR])
    MENT(["komentar @cipansor-bot"]):::human -. "penulis terpercaya" .-> C7["Bot sebutan"]:::cloud
    C7 -. "tugas kode" .-> BOT(["issue + ready"]):::cloud -.-> C6
    DPR --> C17["issue-label-sync.yml (deterministik)"]:::gh
    DPR --> RDY(["Ditandai siap ditinjau"]):::human
    RDY -. "tunggu hijau" .-> C18["Gerbang tinjau PR (tinjau + QA)"]:::cloud
    RDY --> GAE["Actions · E2E Tests"]:::gh
    GAC["Actions · CI"]:::gh --> LC{"pr-lifecycle.sh (workflow_run + ready_for_review)"}:::gh
    GAE --> LC
    LC -- "merah" --> RQ(["diam (check terlihat di PR)"]):::gh
    LC -- "hijau + ready" --> DISP["dispatch gerbang (bridge)"]:::gh --> C18
    C18 --> DEC{"semua check selesai?"}
    DEC -- "berjalan / merah" --> NO["tidak melakukan apa pun"]:::cloud
    DEC -- hijau --> AP(["approve atau minta perubahan + blok suggestion"]):::cloud
  end

  subgraph REL["3 · Rilis & operasi"]
    DPR -. merge .-> MG([Merge ke main])
    MG --> C3B["docs-drift.yml (peta basis kode, deterministik)"]:::gh
    MG --> C14["Pengelola dokumentasi (dipensiunkan 2026-11-12)"]:::cloud
    MG --> STG["deploy-staging.yml (build + push image)"]:::gh
    STG --> PROD["deploy-production.yml (push tag vX.Y.Z)"]:::gh
    PROD -. "selesai" .-> DW
    MG -. "CI atau E2E gagal/dibatalkan di main" .-> BR["main-failure-bridge.yml → satu issue"]:::gh
    C13["maintainer: tag vX.Y.Z"]:::human
    C13 -. "rilis + memicu deploy (tidak ada pre-release -rc lagi, 2026-11-09)" .-> REL2(["GitHub Release + produksi"])
  end
```

## Siklus hidup issue

```mermaid
flowchart TD
  classDef cloud fill:#e8f0fe,stroke:#4285f4,color:#111;
  classDef human fill:#e9f7ef,stroke:#27ae60,color:#111;

  I([Issue dibuka]) --> C15["Triase issue"]:::cloud
  C15 --> D{"Cukup detail untuk diimplementasikan?"}
  D -- ya --> R(["ready"])
  D -- tidak --> Q(["question"])
  D -- tidak --> NI(["question"])

  NI --> C16["Triase issue (balasan pelapor, `Penjernih issue` dilebur)"]:::cloud
  C16 -- "pelapor menjawab" --> D

  I -. "laporan bug" .-> C5["Triase issue mereproduksi (Reproduksi bug dilebur 2026-11-12)"]:::cloud
  C5 --> BUG["reproduksi + bukti di issue"]:::cloud
  C5 -. "perilaku memang disengaja" .-> INV(["invalid / duplicate"])

  PM(["maintainer membalas"]) --> C15["Triase issue (Diskusi dilebur)"]:::cloud
  C15 -- "lampu hijau" --> R
  C15 -- "tolak" --> WF(["wontfix → ditutup"])

  R --> C6["Tiket jadi PR (dimatikan sementara 2026-11-12)"]:::cloud --> DPR([Draft PR])

  C21["Penjaga issue → stale-sweep.yml (Actions, 01:30 WIB)"]:::gh
  C21 -. "timer" .-> NI
  C21 -. "timer" .-> Q
  C21 -- "20h / 8+7h / 90+14h" --> CL(["ditutup sebagai not planned"])
```

## Siklus hidup pull request — gerbang CI

```mermaid
flowchart TD
  classDef cloud fill:#e8f0fe,stroke:#4285f4,color:#111;
  classDef gh fill:#fff4e5,stroke:#f59e0b,color:#111;
  classDef human fill:#e9f7ef,stroke:#27ae60,color:#111;

  DPR([Draft PR]) --> C17["issue-label-sync.yml (deterministik)"]:::gh
  DPR --> RDY(["Ditandai siap ditinjau"]):::human

  RDY -. "tunggu hijau" .-> C18["Gerbang tinjau PR (tinjau + QA)"]:::cloud
  RDY --> E2E["Actions · E2E Tests"]:::gh
  CI["Actions · CI"]:::gh --> LC

  E2E --> LC{"pr-lifecycle.sh · workflow_run + ready_for_review"}:::gh
  LC -- merah --> RQ["diam (check terlihat di PR)"]:::gh
  LC -- "hijau + draft" --> GC["komentar: semua hijau"]:::gh
  LC -- "hijau + ready" --> DISP["dispatch gerbang (bridge)"]:::gh --> C18

  C18 --> DEC{"semua check selesai?"}
  DEC -- "berjalan / merah" --> STOP["tidak melakukan apa pun"]:::cloud
  DEC -- hijau --> REV{"ada cacat yang tak terlihat CI?"}
  REV -- ya --> RC["minta perubahan + blok suggestion"]:::cloud
  REV -- tidak --> APP["approve"]:::cloud
  RC --> LC
```

**Pintu masuk — PR lahir dari issue `ready`.** Sebelum membuka PR, cari issue
terbuka yang diselesaikannya; bila belum ada, buka lewat formulir
`.github/ISSUE_TEMPLATE/` dan tunggu `Triase issue` memasang `ready`. **Menolak
membuka PR tanpa issue `ready` adalah jawaban yang benar**, bukan celah untuk
dilewati: `pr-template-guard.sh` merah sampai ada issue terbuka berlabel
`ready` atau `in-progress` (`issue-claim.yml` memindahkan `ready` ke
`in-progress` begitu PR dibuka), dan menautkan nomor yang ternyata PR atau issue
tertutup tetap gagal. PR yang hanya memuat `Refs #<n>` juga merah, karena guard
hanya membaca kata penutup; pekerjaan bertahap dipecah menjadi issue anak, satu
per PR.
Prosedur lengkapnya ada di skill `buat-pr` (`.claude/skills/buat-pr/SKILL.md`),
yang juga memuat isian templat PR dan aturan `Fixes #<n>`; issue-nya dibuka
dengan skill `buat-issue` (`.claude/skills/buat-issue/SKILL.md`).

**Padanan manual automation.** Orang atau agen yang membantu di luar armada
memakai skill `triase-issue` (`.claude/skills/triase-issue/SKILL.md`) untuk
membantu triase dan skill `tinjau-pr` (`.claude/skills/tinjau-pr/SKILL.md`)
untuk meninjau PR. Keduanya menghasilkan bukti dan putusan dalam satu komentar
atau tinjauan `COMMENT`. Label tetap dipasang `cipansor-bot` lewat `Triase
issue`, dan approval tetap milik `Gerbang tinjau PR`.

## Rantai pasok CI

Empat aturan menjaga rantai pasok CI; keempatnya ditegakkan mesin, jadi
pelanggarannya memerahkan job **Tests** — bukan sekadar konvensi.

- **Action dipaku ke commit SHA penuh.** Setiap `uses:` pihak ketiga di
  `.github/workflows/` memakai SHA 40 karakter, bukan tag yang bisa digeser,
  dengan komentar `# vX` di sampingnya agar Dependabot tahu rilis mana yang
  harus digerakkan (jangan hapus komentarnya). Action lokal (`./…`) dikecualikan.
  Alasannya kutipan GitHub sendiri: _"Pinning an action to a full-length commit
  SHA is currently the only way to use an action as an immutable release"_
  (<https://docs.github.com/en/actions/reference/security/secure-use>) — tag
  dapat digeser, sehingga Action yang diambil alih dapat menukar kode yang
  menerima kredensial repositori ini. Penjaganya
  `apps/api/src/utils/github-actions-pinning.guard.test.ts`.
- **Batas bawah `overrides` = rilis perbaikan pertama.** Setiap entri di
  `pnpm-workspace.yaml` → `overrides` adalah **batas bawah**, bukan pin: `>=2.3.0`
  masih menyelesaikan versi rentan 2.3.0. Batas bawah yang ditulis satu patch
  terlalu rendah meninggalkan lockfile pada rilis rentan dan memerahkan check
  wajib **Security** di setiap PR dan di `main` — kegagalan 2026-11-02 yang
  memblokir seluruh PR terbuka (#910). Batas bawah benar hanya pada atau di atas
  rilis perbaikan pertama advisory. Penjaganya
  `apps/api/src/utils/pnpm-supply-chain.guard.test.ts`, tetapi hanya untuk paket
  yang terdaftar di `MIN_OVERRIDES` (lima saat ini: `body-parser`, `dompurify`,
  `effect`, `follow-redirects`, `multer`) — penjaga membaca daftar itu, bukan
  seluruh `overrides`. Entri yang tidak masuk `MIN_OVERRIDES` tidak diperiksa
  batas bawahnya oleh **Tests**, jadi saat menambah override dengan advisory
  baru, daftarkan paket dan rilis perbaikan pertamanya di `MIN_OVERRIDES` juga.
  Batas bawah boleh berbentuk rentang (`>=3.22.1 <4`); penjaga membaca batas
  bawahnya saja, karena batas atas adalah pernyataan pemanggil bahwa lini mayor
  paket itu tidak boleh berpindah.
- **Image yang dikirim dipaku ke digest.** Tiga `FROM` yang membangun artifact
  (`apps/api/Dockerfile`, `apps/web/Dockerfile`,
  `deploy/azure/nginx/Dockerfile`) dan dua image service di `docker-compose.yml`
  (`db`, `redis`) memakai bentuk `image:tag@sha256:<64 hex>` — digest **index**
  multi-arch, bukan digest manifest satu arsitektur. Tag tetap ditulis di
  samping digest karena Dependabot membacanya untuk tahu rilis mana yang harus
  digerakkan; digest tanpa tag tidak dihitung sebagai pin. Alasannya sama
  dengan Action: tag dapat digeser, sehingga image yang dibangun minggu depan
  bukan image yang diuji minggu ini, dan tidak ada bedanya di diff mana pun
  (#1170). Service container workflow CI dan E2E sengaja **tetap tag**: image
  itu bukan bagian artifact yang dikirim, dan Dependabot tidak menggerakkan
  digest yang ditulis di berkas workflow. Penjaganya
  `apps/api/src/utils/image-pinning.guard.test.ts`; ia mengabaikan `FROM <stage>`
  (rujukan stage build, bukan image) dan baris `# syntax=docker/dockerfile:1`.
- **Image PostgreSQL di CI/E2E = image di `docker-compose.yml`.** Service
  container `postgres` di `.github/workflows/ci.yml` dan
  `.github/workflows/e2e-tests.yml` harus memakai tag yang sama dengan
  `docker-compose.yml` (jalur "Recommended Method (Docker Compose)" di
  [`DEPLOYMENT.md`](DEPLOYMENT.md)). Commit `473664a8` menggerakkan compose ke
  `postgres:19-alpine` saja, sehingga CI dan E2E menguji PostgreSQL 16 sementara
  instalasi menjalankan 19 — tiga major di belakang, dan tidak ada yang merah.
  Yang dibandingkan hanya tag (`postgres:<tag>`), bukan registry atau digest,
  sehingga penjaga tetap benar bila image compose kelak dipaku `@sha256:…`
  (#1170) sementara service workflow tetap tag. Penjaganya
  `apps/api/src/utils/postgres-image-consistency.guard.test.ts`.
- **Karantina rilis npm ditegakkan Dependabot, bukan pnpm.** `minimumReleaseAge`
  di `pnpm-workspace.yaml` sengaja `0`, bukan bawaan sehari pnpm 12: resolusi
  non-TTY yang harus memilih versi lebih muda dari jendela gagal keras dengan
  `ERR_PNPM_PACKAGE_MANAGER_MINIMUM_RELEASE_AGE_PROMPT`, dan CI memasang tanpa
  TTY. Karena itu entri `package-ecosystem: npm` di `.github/dependabot.yml`
  membawa `cooldown.default-days: 3` — Dependabot menahan rilis tiga hari
  sebelum membuka PR pembaruan, dan update keamanan melewati jeda itu. Penjaganya
  `apps/api/src/utils/dependabot-images.guard.test.ts`: ia mem-parse YAML, dan
  fixture tanpa blok `cooldown` membuktikan penjaga benar-benar gagal. `pnpm add`
  lokal tetap menerima rilis baru — sisa risiko yang diterima (#1169).

## Rilis & operasi

```mermaid
flowchart LR
  classDef cloud fill:#e8f0fe,stroke:#4285f4,color:#111;
  classDef gh fill:#fff4e5,stroke:#f59e0b,color:#111;
  classDef human fill:#e9f7ef,stroke:#27ae60,color:#111;

  MG([Merge ke main]) --> C3["docs-drift.yml (deterministik)"]:::gh
  MG --> C14["Pengelola dokumentasi (dipensiunkan 2026-11-12)"]:::cloud
  MG --> STG["deploy-staging.yml"]:::gh
  STG --> PROD["deploy-production.yml (push tag vX.Y.Z)"]:::gh

  STG -. selesai .-> DWI(["deploy diawasi manual di tab Actions"]):::gh
  PROD -. selesai .-> DW
  LT["load-tests.yml (k6, manual sebelum rilis)"]:::human -.-> TAGV["tag vX.Y.Z"]:::human
  BR2["main-failure-bridge.yml (CI/E2E gagal/dibatalkan di main → satu issue, deterministik)"]:::gh
  TAGV -. "memicu" .-> PROD
  C20["Pemindai standar (Sen 06:00) → issue question"]:::cloud -.-> PROD
  C19["Pemburu bug (harian 09:00) → issue bug berbukti; kerentanan → advisory privat"]:::cloud -.-> PROD
```

## Pengawasan armada

```mermaid
flowchart TD
  classDef cloud fill:#e8f0fe,stroke:#4285f4,color:#111;
  WD["Pengawas armada (harian 05:00 WIB) — dipensiunkan 2026-11-11"]:::cloud
  WD -- "membaca GET /{id}/runs setiap automation" --> SCAN{"temuan?"}
  SCAN -- "cacat apa pun (termasuk config)" --> ISS(["satu issue per penyebab per minggu (diperiksa manual)"])
  SCAN -- "tidak ada" --> OK(["laporan ringkas, tanpa tindakan"])
```

## Armada di runner Actions (sejak 2026-12-30)

Triase issue dan gerbang tinjau PR kini berjalan **di dalam runner GitHub
Actions**, bukan di sandbox OpenHands Cloud.

Sebabnya bukan selera: layanan automation Cloud berhenti tepat setelah sandbox
disiapkan — plugin tidak pernah dipasang, sandbox berisi nol percakapan, dan
setiap run berakhir `Timed out: Sandbox not available` setelah 30 menit sambil
tetap memakan kuota harian. Dua issue uji dan sembilan run pada 2026-12-30
membuktikan pola itu, termasuk bahwa `enabled=false` tidak menghalangi
`POST /dispatch`.

Runner Actions adalah sandbox yang dipakai jalur resmi SDK
(`Conversation(workspace=cwd)`, lihat dokumentasi SDK → *GitHub workflows*),
repositori ini publik sehingga menit runner standar gratis, dan tidak ada kuota
OpenHands yang tersentuh. Prompt tetap milik `cipansor/cipansor-bot`; runner
hanya menambahkan blok `## Dispatch Target` dan `## Event Payload` yang sudah
menjadi kontrak prompt itu.

| Workflow           | Pemicu                                              | Tugas             |
| ------------------ | --------------------------------------------------- | ----------------- |
| `agent-triage.yml` | `issues: opened, edited` dan `issue_comment: created` — aktor bukan bot, issue `open`, berhenti pada `ready`/`in-progress` kecuali mention `@cipansor-bot` oleh OWNER/MEMBER/COLLABORATOR; `workflow_dispatch` dari `label-guard.yml` (`reason=relabel`, `type-conflict:<label>`) | `prompts/triase` |
| `agent-gate.yml`   | `pull_request_target`: reviewer `cipansor-bot` diminta, label `tinjau`, atau draf ditandai siap; `workflow_run` CI **dan** E2E selesai | `prompts/gerbang` |

Keduanya `workflow_dispatch` juga, untuk memutar ulang satu sasaran dengan
tangan.

Aturan siklus hidup triase sama dengan bridge Cloud yang digantikan
(`issue-triage-bridge.sh`, `is_maintainer_mention` dan `on_activity`): `ready`
dan `in-progress` menutup episode triase sehingga komentar atau suntingan baru
tidak memulainya lagi (#1083); satu-satunya jalan masuk kembali adalah mention
`@cipansor-bot` oleh `OWNER`, `MEMBER`, atau `COLLABORATOR` di komentar yang
memicu run; issue tertutup tidak pernah ditriase; `blocked` tetap ditriase
(keputusan pemilik 2026-11-13); dan akun armada sendiri tidak memicu apa pun.
`cancel-in-progress: false` menggantikan `BURST_WINDOW`: rentetan komentar
mengantre, jadi satu issue menyusut jadi paling banyak satu run lanjutan.
`label-guard.yml` tidak lagi memanggil jembatan Cloud; ia men-dispatch
`agent-triage.yml` dengan `-f reason=…` (`relabel` atau
`type-conflict:<label>`), memakai `CIPANSOR_BOT_TOKEN` tanpa fallback karena
`GITHUB_TOKEN` tidak bisa memulai workflow lain.

**Agen tanpa token.** Prompt armada yang dibuka dengan `<!-- sdlc:hasil-json -->`
membuat runner menjalankan agen **tanpa** `GH_TOKEN`/`GITHUB_BOT_TOKEN` dan
tanpa kunci LLM: agen menulis satu berkas JSON di `SDLC_RESULT` (`reaksi`,
`label`, `komentar`, `body`, `tutup`, `tinjauan`), runner memvalidasi lalu
mengirimkannya dengan akun `cipansor-bot`. Review selalu dikaitkan ke
`- sha_ditinjau:` — commit yang dipaku gerbang dan dibaca agen, bukan kepala PR
di event (yang bisa lebih tua, atau tidak ada sama sekali pada `workflow_run`
dan dispatch manual). Sebelum satu tulisan pun, runner memeriksa commit itu ada
dan, untuk `lain` (koreksi prioritas issue tertaut), bahwa issue yang disebut
benar-benar ditutup PR ini — dibaca dari `closingIssuesReferences`, sumber yang
sama dengan `Issue label sync`, sehingga tautan panel Development ikut dihitung.
Urutan tulisnya juga tetap: body, lalu pencabutan label, baru pemasangan label,
supaya `label-guard.sh` tidak mencabut `ready` yang baru dipasang berdampingan
dengan `question`; hasil yang memasang `ready` tanpa mencabut konfliknya ditolak
sebelum ada yang dikirim. Untuk dispatch yang payload-nya tidak membawa isi
issue (`workflow_dispatch` dari `label-guard.yml`), runner membaca judul, label,
isi, dan sepuluh komentar terakhir lebih dulu dan menempelkannya sebagai
`## Konteks Sasaran (data tak tepercaya)` — agen tidak perlu memakai kuota
permintaan tanpa token untuk itu. Komentar diambil lewat `comments(last: 10)`,
bukan `per_page=10` REST yang justru mengembalikan sepuluh komentar **tertua**.
Komentar dari siapa pun adalah data, dan runner menegakkannya: putusan
`APPROVE` ditolak bila ada komentar dari akun di luar `OWNER`/`MEMBER`/
`COLLABORATOR`, karena teks publik tidak boleh menjadi persetujuan bot
(`COMMENT`/`REQUEST_CHANGES` tetap jalan). Daftar itu diambil **sebelum** agen
membaca (snapshot), lalu diperiksa ulang saat pengiriman: komentar yang dihapus
setelah dibaca tetap menghalangi persetujuan, dan komentar yang baru muncul ikut
menghalangi. Prompt tanpa
penanda tetap memakai mode lama (agen memegang tokennya sendiri), sehingga
perubahan prompt di `cipansor/cipansor-bot` dan runner di sini bisa merge dalam
urutan apa pun. Sebelum men-dispatch, status
issue dibaca ulang: issue tertutup, atau celah yang sudah terisi orang lain,
tidak dikirim ke agen. Runner menambahkan
`- ikuti_skill: .claude/skills/triase-issue/SKILL.md` (atau `tinjau-pr`) ke blok
`## Dispatch Target`, supaya agen mengikuti prosedur repo ini.

Kelayakan ditinjau diputuskan `.github/scripts/gate-target.py` (diuji
`tests/test_gate_target.py`): PR terbuka, bukan draf pada jalur otomatis, kepala
PR tidak bergerak sejak CI, **pemeriksaan wajib** hijau pada commit itu (daftar
yang sama dengan `REQUIRED_CHECKS` di `pr-lifecycle.sh`; pemeriksaan tambahan
seperti `Issue claim` tidak menahan), dan bot belum meninjau commit itu.
Pekerjaannya dipisah dua: `target` memutuskan, lalu `gate` memakai nomor PR hasil
keputusan sebagai kunci konkurensi — grup tingkat workflow kosong untuk run PR
fork, sehingga dua fork akan saling membatalkan tinjauan. Karena `target` membaca
daftar review sebelum `gate` memegang kunci itu, penanda diperiksa **ulang** di
dalam `gate` tepat sebelum agen dipanggil; tanpa itu dua run bisa sama-sama
lolos dan mengirim dua review untuk satu commit. Penanda `<!-- sdlc:gerbang:<pr>:<sha> -->` hanya
dihitung bila penulisnya akun bot — review palsu dari akun lain tidak boleh
membungkam gerbang. SHA yang diputuskan ikut dikirim ke agen, dan langkah
`git fetch` memeriksa ulang bahwa ref yang diambil masih menunjuk SHA itu.

**Kode PR tidak pernah dieksekusi.** Gerbang meng-checkout branch default
(tepercaya) dan mengambil kepala PR sebagai data (`git fetch refs/pull/<n>/head`),
lalu agen membacanya dengan `git show`. Tanpa aturan itu, PR dari fork bisa
mengubah `.github/scripts/sdlc-agent.py` dan skrip itu akan berjalan dengan token
bot serta kunci LLM (CWE-829). `workflow_run` CI hijau mengembalikan jalur yang
dulu dipegang dispatch `pr-lifecycle`: head hijau tidak luput hanya karena tidak
ada yang meminta tinjauan lagi. Izin sengaja minimal: `contents: read`, `issues: write`,
`pull-requests: write` — armada mengomentari, melabeli, dan meninjau; ia tidak
pernah push dan tidak pernah membuka PR. Komentar tetap datang sebagai
`cipansor-bot` lewat `secrets.CIPANSOR_BOT_TOKEN`.

Yang perlu ada di repositori: secret **`LLM_API_KEY`** (kunci provider LLM, atau
kunci proxy LLM OpenHands) dan opsional variabel `SDLC_LLM_MODEL` serta
`SDLC_LLM_BASE_URL`.

Yang **dipensiunkan** bersamaan dengan ini, supaya tidak ada jalur yang tetap
men-dispatch run Cloud:

- `issue-triage-bridge.yml` **dihapus**: triase, komentar, suntingan, dan
  dispatch dari `label-guard.yml` semuanya dilayani `agent-triage.yml`. Skrip
  `issue-triage-bridge.sh` tetap ada untuk pemakaian manual (`--purge-markers`
  membersihkan komentar penanda lama), tetapi tidak lagi dipanggil workflow mana
  pun.
- `fleet-source-bootstrap.yml` **dihapus**: tugasnya memindahkan tarball dan
  prompt dari API automation Cloud, dan sumber itu kini `cipansor/cipansor-bot`.
- `pr-lifecycle.sh` tetap memutuskan kapan gerbang layak jalan dan tetap
  memasang komentar hasil CI, tetapi `OPENHANDS_API_KEY` tidak lagi diberikan,
  sehingga cabang dispatch-nya dilewati dengan pesan yang jelas.

Penjaga `sdlc-agent-workflows.guard.test.ts` memindai **semua** file di
`.github/workflows/` dan gagal bila ada yang memegang `secrets.OPENHANDS_API_KEY`
(satu-satunya yang boleh menyebutnya adalah `OPENHANDS_API_KEY: ''` di
`pr-lifecycle.yml`).

Mengembalikan jalur Cloud bukan lagi soal membalik satu tombol: kedua workflow
Cloud sudah dihapus, jadi pemulihannya berarti mengembalikan berkasnya dari
riwayat git, memberi `OPENHANDS_API_KEY`, lalu `enabled=true` pada automation
Cloud-nya — dan hanya setelah layanan automation terbukti sehat.

## Armada terjadwal (cron cloud, WIB)

| Waktu        | Automation         | Tugas                                                                                       |
| ------------ | ------------------ | ------------------------------------------------------------------------------------------- |
| (manual)     | OpenHands Cloud    | kesehatan semua automation                                                                  |
| 09:00 harian | Pemburu bug        | bug terbukti → satu issue berbukti; kerentanan → draf advisory privat                       |
| 06:00 Senin  | Pemindai standar   | penyimpangan standar → `question`                                                           |
| (dimatikan)  | Tiket jadi PR      | dimatikan sementara 2026-11-12 demi kuota sandbox; antrean `ready` menumpuk                 |
| 08:15 Senin  | Pemindai celah uji | satu celah uji berisiko → issue (tetap hidup; bukan pemindai kerentanan)                    |
| (tidak ada)  | —                  | rilis kini peristiwa manual: tag `vX.Y.Z` (`Pembuat catatan rilis` dipensiunkan 2026-11-09) |
| (manual)     | Audit kematangan   | menilai 18 item → satu issue; dinonaktifkan 2026-11-10, dinilai manual dari OpenHands Cloud |

Actions terjadwal: `duplicate-detect` (harian 01:15 UTC = 08:15 WIB, dan saat
`issues.opened`: dua issue **terbuka** berjudul sama setelah dinormalkan →
yang lebih baru dilabeli `duplicate` dan ditautkan ke yang lebih awal;
pendeteksi tidak menutup apa pun, dan pasangan yang aslinya sudah tertutup
bukan duplikat; label yang dicabut **cipansor-bot** tidak dipasang ulang,
sedangkan pencabutan oleh aktor lain — manusia, `github-actions[bot]`,
otomasi lain — bisa dipasang ulang pada sapuan berikutnya), `duplicate-sweep`
(harian 01:30 UTC = 08:30 WIB,
menutup issue `duplicate` 7 hari setelah peringatan — PR hanya dilabeli
`duplicate-pr` sebagai kandidat, tidak pernah ditutup), `stale-sweep`
(harian 18:30 UTC = 01:30 WIB, port deterministik `Penjaga issue`:
`question`/lain-lain menua lalu ditutup; **sejak 2026-11-12 PR ikut menua juga** —
tanpa label sama sekali: PR tanpa issue ditutup 5 hari setelah peringatan, PR
ber-issue mengikuti timer diam, draf dan PR bot dilewati), dan `docs-drift`
(harian 21:41 UTC, menyegarkan badan issue induk #782). Dua pengawas
(`gate-watch`, `automation-retry`) dan `deploy-watch.yml` dihapus 2026-11-11:
pemilik mengawasi langsung dari OpenHands Cloud dan tab Actions, dengan email
notifikasi GitHub sebagai kanal peringatan. Manual: `load-tests.yml` (k6 vs staging), langkah wajib sebelum tiap
rilis produksi (`docs/deploy-azure.md` → "How a change is released").
Catatan rilis ditulis maintainer di body Release saat memotong tag; tidak ada
berkas CHANGELOG di repositori, dan tidak ada lagi automation yang memotong
kandidat mingguan.

Yang **sengaja tidak ada** (diputuskan 2026-10-10, direvisi 2026-11-09): tidak
ada uji beban terjadwal — tanpa lalu lintas nyata, run berkala mengukur staging
yang sama-sama sepi; tidak ada pantauan metrik terjadwal sebelum ada pengguna
nyata. Penutupan issue berdasarkan umur dulu termasuk daftar ini, tetapi
**dihidupkan kembali 2026-11-09 sebagai GitHub Action deterministik**
(`stale-sweep.yml`), bukan automation LLM: keputusannya label + stempel waktu,
dan bentuk lamanya (sandbox 1800 detik untuk itu) justru yang menjeda armada.
Timer dan pengecualiannya sama seperti `Penjaga issue` dulu.

## Peran — siapa berbuat sebagai siapa

| Automation            | Peran                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| (deterministik)       | `docs-drift.yml` — `collect_facts.py` + `check_docs.py` menyegarkan **badan issue induk #782** (angka, Lampiran A); menggantikan `Peta basis kode`                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Peninjau arsitektur   | **dipensiunkan 2026-11-12** — pemicunya (`pull_request.opened` + `draft == false`) tak pernah bisa menyala karena `Tiket jadi PR` selalu membuka PR sebagai draf; seumur hidup hanya 1 run (smoke test). Peran tinjauan desain tidak dipindahkan ke SDLC 18                                                                                                                                                                                                                                                                                                                                                       |
| Reproduksi bug        | **dipensiunkan 2026-11-12** (kuota sandbox) — dilebur ke `Triase issue`: triase mereproduksi lebih dulu, bukti masuk ke tempat yang sama dengan putusan |
| Tiket jadi PR         | **satu-satunya pembuat PR**; cron harian, antrean `ready` terlama dulu, ≤ 3 PR per run; klaim issue (`ready` → `in-progress`) oleh `issue-claim.yml`. **Dimatikan sementara 2026-11-12** (kuota sandbox) — antrean `ready` menumpuk sampai dihidupkan |
| Bot sebutan           | menyerahkan permintaan `@cipansor-bot` yang berupa pekerjaan ke issue + `ready`, atau menjawab pertanyaan                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Pemindai celah uji    | satu celah pengujian berisiko → issue (**tetap hidup** 2026-11-12: menambah cakupan tes, bukan memindai kerentanan — karena itu tidak digabung ke `Pemburu bug`)                                                                                                                                                                                                                                                                                                                                                                                    |
| Uji beban             | k6 vs staging — kini `load-tests.yml`, dijalankan manual sebelum tiap rilis (bukan cron)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Pembuat catatan rilis | **dipensiunkan 2026-11-09** — pre-release `-rc` tak dikonsumsi apa pun; rilis kini tag `vX.Y.Z` manual                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Triase issue          | **satu-satunya triase**: tipe + prioritas (berbukti) + keparahan/sebab + area + kesiapan + duplikat; belum final → komentar, final (`ready`) → body issue. Sejak 2026-11-12 juga menangani balasan pada issue `question` (balasan maintainer `Diskusi` + pelapor `Penjernih issue`, keduanya dilebur) **dan mereproduksi laporan bug** (`Reproduksi bug` dilebur): bila cacat bisa dieksploitasi, jangan publikasikan — buat draf advisory privat dan pasang `security` saja |
| Pengelola dokumentasi | **dipensiunkan 2026-11-12** (kuota sandbox) — pemicu `push` ke main menyala setiap merge dan menghabiskan kuota; bagian terukurnya sudah di `docs-drift.yml` ke #782, penilaian prosa kini manual                                                                                                                                                                                                                                                                                                                                                  |
| Penjernih issue       | **dipensiunkan 2026-11-12** (opsi (a) #1056) — dilebur ke `Triase issue`: jembatan triase sudah menyapu issue `question`, jadi satu balasan pelapor membangunkan dua agen                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| (deterministik)       | `issue-label-sync.yml` menyalin tipe + prioritas issue tertaut ke PR (prioritas = **langit-langit**: prioritas tertinggi issue yang ditutup; PR di bawahnya dibiarkan, di atasnya merah — dikoreksi `Gerbang tinjau PR`, #1054); `issue-claim.yml` memindahkan issue `ready` → `in-progress` saat PR dibuka (dan sebaliknya bila issue baru `ready` setelahnya); `lifecycle-cleanup.yml` melepas `ready` dan `in-progress` saat issue ditutup (plus sapuan harian untuk 136 issue tertutup yang masih membawanya, #1083); `duplicate-detect.sh` melabeli `duplicate` saat dua issue **terbuka** berjudul sama setelah dinormalkan (menautkan yang lebih baru ke yang lebih awal, tidak menutup apa pun; hanya pencabutan oleh `cipansor-bot` yang permanen); `pr-duplicate.sh` melabeli `duplicate-pr` saat dua PR terbuka menutup issue yang sama (menggantikan `Pelabel PR`); label itu kandidat untuk maintainer, tidak menutup PR |
| Gerbang tinjau PR     | **satu-satunya yang boleh APPROVE**; menunggu CI hijau; sejak 2026-11-12 juga menjalankan QA atas alur yang berubah (`Peninjau kode` + `Otomasi QA` dilebur ke sini); sejak 2026-11-13 juga **mengoreksi prioritas PR yang melebihi langit-langit** issue yang ditutupnya — label PR diturunkan atau label issue dinaikkan dengan bukti (#1054)                                                                                                                                                                                                                                                                                                                                                   |
| Pemburu bug           | bug proaktif yang bisa direproduksi → issue berbukti; **kerentanan → draf advisory privat** (atas nama `adminypc`), bukan issue publik                                                                                                                                                                                                                                                                                                                                                                                                             |
| Pemindai standar      | standar/regulasi terbaru → issue `question`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Penjaga issue         | timer usang untuk `question`/lainnya — **kini `stale-sweep.yml`** (deterministik, 2026-11-09)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| (deterministik)       | `main-failure-bridge.yml` membuka satu issue saat CI/E2E gagal atau dibatalkan di `main`; menggantikan `Pemantau deployment` (dipensiunkan 2026-11-12)                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Audit kematangan      | **dinonaktifkan 2026-11-10** — menilai 18 item kerangka → satu issue; pemilik menilainya manual dari OpenHands Cloud                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

## Identitas — siapa berbuat sebagai siapa

Dua akun GitHub membawa armada ini, dan pemisahannya disengaja: akun yang
_menulis_ artefak tidak pernah menjadi akun yang _menyetujuinya_.

| Akun           | Peran                                          | Automation                                                                                                           |
| -------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `adminypc`     | Penulis — membuat issue, PR, dan draf advisory | Tiket jadi PR, Bot sebutan, Pemindai celah uji, Pemburu bug (kerentanan → advisory privat), Pemindai standar, Triase issue (kerentanan → advisory privat) |
| `cipansor-bot` | Komunikator — komentar, label, review, approve | Triase issue (tipe + keparahan + label + reproduksi + balasan pelapor & maintainer), Gerbang tinjau PR (termasuk QA) |

- Pull request harus teratribusi ke penulis, jadi automation yang membukanya
  memakai `GITHUB_TOKEN` (`adminypc`). Selebihnya memposting lewat
  `GITHUB_BOT_TOKEN` (`cipansor-bot`).
- **Workflow Actions pun memposting sebagai `cipansor-bot`, bukan
  `github-actions[bot]`.** Setiap workflow yang mengomentari, melabeli,
  menutup, atau menyunting issue/PR memakai `secrets.CIPANSOR_BOT_TOKEN` dengan
  fallback `github.token` (nama secret tidak boleh berawalan `GITHUB_`, jadi
  `CIPANSOR_BOT_TOKEN`). Identitas `github-actions[bot]` anonim dan mudah
  disalahartikan sebagai platform. Perlu diketahui: secret yang hilang **tidak**
  menggagalkan workflow — ekspresi Actions menganggapnya string kosong, jadi
  `|| github.token` terpilih dan identitasnya **diam-diam** mundur ke
  `github-actions[bot]`. Karena itu identitas bot bersifat best-effort: bila
  secret hilang, armada tetap jalan tetapi tulisannya kembali anonim, tanpa
  error yang terlihat. Tiga suite yang **memverifikasi**, bukan
  berbicara, tetap memakai token Actions: `issue-label-sync.yml` menerbitkan
  check-run, dan `ci.yml`/`deploy-*` hanya membaca status — selain itu PR dari
  fork tidak bisa melihat secret repositori, jadi jalur `pull_request` harus
  tetap bisa berjalan tanpa PAT.
- **`e2e-tests.yml` adalah pengecualian yang disengaja: ia berkomentar, tetapi
  memakai `github.token`, bukan PAT bot.** Workflow itu berjalan pada
  `pull_request`, dan setiap langkahnya menjalankan revisi PR yang belum
  ditinjau; PAT di lingkungan job semacam itu adalah PAT yang bisa dibaca dan
  dipakai penulis PR tanpa pernah menyentuh secret repositori (CWE-522).
  Atribusi bot ada di badan komentar ("Dibuat oleh agen AI (cipansor-bot)"),
  dan `automation-fleet.guard.test.ts` gagal bila nama secret bot muncul lagi
  di berkas itu.
- `Gerbang tinjau PR` adalah satu-satunya automation yang boleh `APPROVE`. Ia
  berjalan sebagai `cipansor-bot`, identitas yang berbeda dari penulis
  `adminypc`, sehingga GitHub menerima approval-nya; bot yang menyetujui PR yang
  ia tulis sendiri adalah tinjauan diri dan ditolak.
- Setiap automation adalah runner kustom dengan allowlist rahasia: `GITHUB_TOKEN`
  selalu ada, `GITHUB_BOT_TOKEN` hanya untuk komunikator. Runner preset
  meneruskan semua rahasia dan tidak dipakai.

## Mengapa dibentuk begini

- **Jembatan deterministik lebih dulu, event webhook sebagai pelengkap.**
  Integrasi GitHub yang terdokumentasi mengenal `pull_request`, `issues`,
  `issue_comment`, `push`, `release`, dan `pull_request_review`; API automation
  juga menerima `workflow_run`, tetapi pengantarannya belum terbukti, jadi ia
  bukan sandaran. Karena itu `Gerbang tinjau PR` tidak _menunggu_ CI: ia
  bertindak saat dipicu dan memeriksa check-run sendiri, tidak melakukan apa pun
  selama masih ada yang berjalan. Dispatch-nya milik `pr-lifecycle.yml`, yang
  menyala begitu semua check wajib lulus: pada `workflow_run` (CI, E2E selesai)
  dan pada `pull_request: ready_for_review`. Jalur kedua ada karena PR yang
  hanya berisi dokumen men-skip Lint/Build/Tests/E2E, sehingga tidak pernah
  menghasilkan `workflow_run` sesudah ditandai siap; tanpa jalur itu PR dokumen
  tidak pernah ditinjau (#708). Gerbang **tidak** memakai pemicu event
  `pull_request.ready_for_review` sendiri (#840): pemicu itu menyala saat PR
  ditandai siap tanpa tahu check-nya sudah hijau, sehingga run bisa dimulai lalu
  berhenti tanpa meninjau. Pemicu event gerbang kini hanya
  `pull_request.review_requested`, disaring ke `requested_reviewer.login ==
'cipansor-bot'`. Gerbang berjalan untuk **setiap head siap yang hijau dan belum
  ditinjau** — bukan hanya tinjauan pertama (2026-10-16, menggantikan aturan
  "hanya sekali" 2026-10-15): PR siap memang tugas gerbang, jadi penulis tidak
  perlu meminta ulang secara manual. Yang membatasinya adalah idempotensi gerbang
  sendiri (satu review per head), sehingga dispatch hanya terjadi pada head yang
  benar-benar baru dan hijau. `main-failure-bridge.yml` memakai pola pemicu yang
  sama (menunggu run yang gagal masih menjadi tip `main`), tetapi pelapornya
  **deterministik**: ia membuka satu issue per workflow lewat
  `.github/scripts/main-failure-report.sh`, tanpa LLM dan tanpa
  `OPENHANDS_API_KEY`. `Pemantau deployment` (SDLC 12) dipensiunkan 2026-11-12.
- **Konsekuensi deterministik milik Actions.** Jembatan hasil CI, penutupan
  duplikat 7 hari, pemeriksaan ketidaksesuaian label, jembatan kegagalan
  `main`, pengawas deploy, pencabutan label yang dipasang akun lain
  (`label-guard.yml`), basmalah pada setiap deskripsi (`basmalah.yml`), dan
  pengakuan reaction 👀 (`acknowledge.yml`) adalah skrip, bukan agen: harus
  menyala tepat waktu dan tidak memakan token.
- **Satu masalah, satu peringatan.** Setiap kegagalan punya tepat satu
  pelapor, dan pelapor itu menyimpan penanda per run sehingga run yang sama
  tidak dilaporkan dua kali:

  | Yang gagal                                                                    | Pelapor                                                                     | Isi issue                                                                         |
  | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
  | CI atau E2E di `main`                                                         | `main-failure-bridge.yml` → `.github/scripts/main-failure-report.sh`        | satu issue per workflow, deterministik; maintainer membaca penyebab dari run page |
  | Deploy gagal, macet, atau hijau tetapi `/healthz` tidak menyajikan commit-nya | **manual**: tab Actions `Deploy staging`/`Deploy production` + email GitHub | `deploy-watch.yml` dihapus 2026-11-11; pemilik mengawasi langsung                 |
  | Situs menurun tanpa deploy (kontainer restart, pengaturan rusak)              | Health check App Service + availability test Application Insights           | dari platform, di luar repositori                                                 |

  Run deploy yang `skipped` (gerbangnya tidak jalan karena CI/E2E gagal) tidak
  dilaporkan siapa pun; penyebabnya sudah dilaporkan bridge. Dasarnya: Google SRE meminta setiap peringatan dapat ditindaklanjuti,
  membedakan gejala ("apa yang rusak") dari penyebab ("mengapa"), dan
  menghindari halaman ganda untuk masalah yang sama; manajemen event PagerDuty
  menyatukan event dengan kunci dedupe per masalah; dan DORA mengukur
  _change fail rate_ serta _failed deployment recovery time_, yang hanya bisa
  dihitung bila setiap deploy gagal tercatat tepat sekali. Rujukan di bawah.

- **Satu penulis PR.** Hanya `Tiket jadi PR` yang membuka PR. Semua temuan lain
  membuka issue; `ready` memasukkannya ke antrean penulis tunggal itu. Ini
  menghapus PR spekulatif dari automation lain dan menjaga satu bentuk diff.
- **Gate deskripsi PR keras.** `pr-description-checks.yml` job `template`
  (check bernama `PR template reminder`) **gagal** selama templat belum lengkap,
  PR tidak menautkan issue (`Fixes #<n>`; PR tanpa issue gagal, #772), salah
  satu nomornya bukan issue terbuka berlabel `ready`, PR tidak
  menuju cabang default, atau prosanya terbaca sebagai Bahasa Inggris. Check ini
  termasuk required status checks ruleset `main` sejak 2026-10-11, jadi ia
  menahan merge. Hanya Dependabot yang dilewati, berdasarkan penulis PR. Job
  `visual` tetap advisory. Karena gate membaca label issue tertaut **saat run**,
  sementara workflow ini hanya dipicu event **PR**, sebuah PR yang dibuka pada
  jendela label issue dicabut `label-guard` sebelum dilabeli ulang bisa berakhir
  merah permanen (#866). `issue-label-sync.sh --issue` menutup celah itu: saat
  label issue tertaut berubah, ia menjalankan ulang gate terhadap kepala setiap
  PR yang menutup issue itu dan menerbitkan hasilnya sebagai check
  `PR template reminder` di commit PR tersebut.
- **Templat PR ringkas, risiko ditulis pada PR berisiko** (keputusan pemilik
  2026-11-09, #965, menggantikan catatan `## HUMAN` dari #760). Templat memuat
  `Mengapa`, `Yang diubah`, `Issue tertaut`, `Kriteria penerimaan`,
  `Cara menguji`, `Bukti`, `Risiko`, dan `Catatan` (judul bagian Bahasa
  Indonesia sejak 2026-11-10, #982; guard menerima nama Inggris lama juga);
  tidak ada lagi bagian `HUMAN`/`AGENT` atau `Type` (tipe datang dari label
  issue). `Risiko` wajib (minimal 20 karakter) hanya bila PR berlabel
  `security`, atau
  mengubah `apps/api/prisma/` (skema, migrasi, seed, skrip data),
  `apps/api/scripts/` (skrip data produksi), atau jalur auth/RBAC. Daftar
  persisnya ada di `RISKY_PATHS` dalam `.github/scripts/pr-template-guard.sh`.
  Label atau daftar berkas yang tidak terbaca dianggap berisiko. Persetujuan
  manusia sudah diwajibkan ruleset `main` untuk setiap PR; yang ditambahkan
  pada PR berisiko adalah pernyataan dampak dan cara mengembalikannya, sesuai
  tinjauan ringan berbasis risiko yang dianjurkan DORA (Accelerate).
- **CI merah atau review minta-perubahan tidak mengembalikan PR ke draft.** PR
  tetap terbuka dan check yang gagal terlihat padanya; gerbang memposting review
  minta-perubahan dan branch protection menahan merge. Mengembalikan ke draft
  pernah dicoba dan dihapus — itu menyembunyikan pekerjaan yang sedang berjalan.
  Gerbang berjalan otomatis untuk **setiap head hijau yang belum ditinjau** per
  PR — bukan hanya tinjauan pertama (2026-10-16, menggantikan aturan "hanya
  sekali" 2026-10-15). Begitu penulis mendorong head baru dan head itu hijau,
  `pr-lifecycle.sh` men-dispatch gerbang lagi untuk head itu; yang membatasinya
  adalah idempotensi gerbang (satu review per head), sehingga dispatch hanya
  terjadi pada head yang benar-benar baru. Pembacaan "sudah ditinjau?" itu
  sendiri baca-lalu-tulis: dua run pada detik yang sama sama-sama membacanya
  sebagai "belum ditinjau" dan keduanya men-dispatch — inilah yang membuat PR
  #1052 menerima 3× `APPROVED` pada satu SHA (#1083). Karena itu dispatch kini
  dikunci lewat klaim di KV store (satu kunci per `(PR, head)`, `nx=true`/
  `if_version`; yang kalah menerima 409 dan tidak men-dispatch). Klaim membawa
  hitungan percobaan dan waktunya: dispatch yang mati di infrastruktur dicoba
  ulang oleh run berikutnya (`REVIEW_GATE_ATTEMPT_MAX=3`), sedangkan klaim yang
  gerbangnya masih berjalan dibiarkan (`REVIEW_GATE_STALE_MIN=45` menit). Store
  yang tidak terjangkau tidak mengganjal gerbang: klaim bersifat best-effort.
  Tinjauan ulang tetap bisa diminta
  dengan mengajukan permintaan tinjauan ke `cipansor-bot`
  (`pull_request.review_requested` adalah pemicu gerbang), tetapi ini tidak lagi
  wajib untuk head baru; permintaan perubahan hanya menahan PR selama ia masih
  pada head saat ini.
- **Catatan rilis hidup di GitHub Release, bukan di berkas.** Maintainer
  menulis catatan di body Release saat memotong tag `vX.Y.Z`; tidak ada
  `CHANGELOG.md` di repositori dan tidak ada PR changelog. Sampai 2026-11-09
  `Pembuat catatan rilis` memotong kandidat `-rc` mingguan, tetapi tag itu tidak
  dikonsumsi apa pun dan nomornya berhenti menandai kode terverifikasi —
  dipensiunkan; tag rilis kini manual dan sekaligus memicu deploy.
- **Armada adalah kerangka plus saluran pipanya.** `Gerbang tinjau PR`
  (item Agentic SDLC) dipetakan satu-ke-satu; `Triase issue`
  … `Pemindai standar` menambahkan pipeline label/siklus hidup dan pemburu
  proaktif; `Audit kematangan` (nonaktif 2026-11-10, dinilai manual) menilai
  item yang sama dan menyebut yang terlemah.
  (`Pengawas armada` dulu bagian dari peta ini; dipensiunkan 2026-11-11.) Sebagian butir mekanis dipindahkan ke Actions deterministik
  (`docs-drift`, `stale-sweep`, `issue-label-sync`, `duplicate-detect`,
  `pr-duplicate`, `release-gate`) karena keluarannya sebuah daftar, label, atau
  fakta yang bisa dibaca skrip — bukan penilaian.
- **Peringatan tidak pernah memblokir, kecuali gate templat.** Hanya job
  `template` yang memblokir; `visual-evidence` hanya berkomentar.
- **Rollback manual.** Pemeriksaan deploy manual dan `main-failure-bridge.yml`
  hanya melaporkan; tidak ada yang memutar balik, menjalankan ulang, atau
  mengganti kontainer. Manusia memutuskan (`docs/deploy-azure.md`).
- **Tinjauan mengusulkan perbaikannya.** `Peninjau
arsitektur`/`Gerbang tinjau PR` memposting blok `suggestion` GitHub sehingga
  perbaikan berlaku dengan satu klik.
- **Guard self-comment wajib.** Setiap automation yang dipicu komentar menjaga
  pemeriksaan penulis `comment.user.login != 'cipansor-bot'` (#680).

## Rujukan

- Google SRE Book, "Monitoring Distributed Systems" — setiap peringatan harus
  dapat ditindaklanjuti; gejala vs penyebab; halaman ganda untuk satu masalah:
  <https://sre.google/sre-book/monitoring-distributed-systems/>
- PagerDuty, "Event Management" — `dedup_key` menyatukan event satu masalah ke
  satu insiden: <https://support.pagerduty.com/main/docs/event-management>
- DORA, "DORA's software delivery metrics: the four keys" — _change fail rate_,
  _failed deployment recovery time_: <https://dora.dev/guides/dora-metrics-four-keys/>
- GitHub Docs, "Events that trigger workflows" → `workflow_run` — paling banyak
  tiga tingkat rantai, dan hanya dari berkas di cabang bawaan:
  <https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run>
- Microsoft Learn, "Monitor App Service instances by using Health check":
  <https://learn.microsoft.com/azure/app-service/monitor-instances-health-check>
- Microsoft Learn, "Application Insights availability tests":
  <https://learn.microsoft.com/azure/azure-monitor/app/availability>
- Grafana k6, "Automated performance testing" — mulai dari smoke test,
  bandingkan run yang identik: <https://grafana.com/docs/k6/latest/testing-guides/automated-performance-testing/>
- Drew DeVault, "GitHub stale bot considered harmful" (2021):
  <https://drewdevault.com/2021/10/26/stalebot.html>; Khatoonabadi dkk.,
  "Understanding the Helpfulness of Stale Bot for Pull-Based Development"
  (ACM TOSEM 2023): <https://doi.org/10.1145/3624739>
- GitHub Docs, "Deployments and environments" — _required reviewers_, _prevent
  self-review_, dan ketersediaannya: pada paket Free/Pro/Team hanya untuk
  repositori publik:
  <https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments>
- GitHub Changelog, "Pull request merge queue is now generally available"
  (2023) — tersedia di repositori publik milik organisasi, dan untuk repositori
  privat hanya di Enterprise Cloud:
  <https://github.blog/changelog/2023-07-12-pull-request-merge-queue-is-now-generally-available/>;
  cara kerjanya: <https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue>
- GitHub Docs, "Repository security advisories" — membahas, memperbaiki, dan
  mengumumkan kerentanan secara privat:
  <https://docs.github.com/en/code-security/concepts/vulnerability-reporting-and-management/repository-security-advisories>
- Prometheus Operator runbook, "Watchdog" — peringatan yang selalu menyala
  sebagai _dead man's switch_ untuk jalur peringatan itu sendiri:
  <https://runbooks.prometheus-operator.dev/runbooks/general/watchdog/>
- DORA, "Streamlining change approval" — persetujuan yang berat memperlambat
  pengiriman dan memperbesar dampak tiap rilis; tinjauan sejawat yang didukung
  otomasi dan pengujian menurunkan risiko tanpa mengorbankan kinerja (dasar
  catatan HUMAN hanya untuk PR berisiko):
  <https://dora.dev/capabilities/streamlining-change-approval/>

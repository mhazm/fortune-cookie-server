# AGENTS.md — Nismara Tracker Server (`nismara-tracker-server`)

Panduan arsitektur, skema MongoDB kritis, dan guardrail operasional untuk backend khusus **`nismara-tracker-server`** (`fortune-cookie-server`, Node.js ESM + Express + Mongoose + Redis).
> Histori detail fase implementasi diarsipkan di `docs/ARCHITECTURE_HISTORY.md`.

---

## 1. Peran & Arsitektur Produksi 24/7

- **Alasan Arsitektur**: Website utama Nismara Transport (`transport.nismara.web.id`) berjalan di Vercel (serverless). Seluruh polling telemetri, checkpoint, job lifecycle, Discord OAuth2 Companion, changelog, dan Live Map dipusatkan di server ini (**24/7 di VPS**: `https://companion.nismara.web.id`, dev lokal: `http://localhost:3100`) dengan persistent MongoDB connection pool + Redis cache agar kuota serverless Vercel aman.
- **Skala**: Melayani ~300+ driver aktif secara bersamaan lintas Windows & Linux (Proton/Wine).
- **Tech Stack**: Node.js (ESM), Express 4, Mongoose 8, Redis (`ioredis` dengan fallback otomatis ke *In-Memory Map Store* TTL 30s saat dev offline), CORS, Dotenv, PM2.

---

## 2. Peta Direktori

```text
nismara-tracker-server/
├── server.js                        # Entry point Express (PORT 3100), route mounts, MongoDB & Redis init
├── ecosystem.config.cjs             # Konfigurasi PM2 24/7 (auto-restart, max_memory_restart 500M)
└── src/
    ├── config/
    │   ├── db.js                    # Persistent MongoDB pool (MONGO_URI || MONGODB_URI) & getNextJobId
    │   └── redis.js                 # Redis client + fallback In-Memory Map Store (TTL 30s)
    ├── middleware/                  # Validasi token driver, HMAC-SHA256 signing, device revocation check
    ├── models/                      # User, Currency, Point, Fleet, Garage, JobHistory, Cargo, Fuel,
    │                                # CurrencyBoost, CommunityGoal, Transaction, dll.
    ├── routes/
    │   ├── me.routes.js             # Profil driver, wallet, fleet, garage, ongoingJob, Discord OAuth2
    │   ├── jobs.routes.js           # POST /start, /checkpoint, /complete, /cancel
    │   ├── telemetry.routes.js      # Live GPS ping Redis, GET /live (?mapId=), GET /cities
    │   ├── points.routes.js         # POST /pay & /use-ticket (diskon kumulatif Booster + Nismara+)
    │   ├── events.routes.js         # Agregasi contracts, coupons, giveaways, ncevents
    │   ├── news.routes.js           # Proxy Sanity CMS Viewer API (SANITY_TOKEN)
    │   ├── changelog.routes.js      # GET /api/tracker/changelog (web, natasya, tracker; cache Redis 120s)
    │   └── updater.routes.js        # GET /version & /update.json -> Cloudflare R2 (releases.nismara.web.id)
    ├── services/jobProcessor.js     # Kalkulasi finansial job, cap +25% plannedDistanceKm, Coaches DLC, update wallet/XP/fleet
    └── utils/cityLocator.js         # Pencocokan koordinat SCS ke kota ETS2/ATS & getCitiesByGame()
```

---

## 3. Aturan Skema Database MongoDB (KRITIS!)

Seluruh query harus 100% kompatibel dengan database utama **`nismara`** (dipakai bersama Website Transport & Bot Natasya):

1. **`user._id` vs `user.discordId`**:
   - **`currencies`** & **`points`**: WAJIB pakai `userId: String(user.discordId)` dan `guildId: process.env.NISMARA_GUILD_ID || "863959415702028318"`.
   - **`fleets`** & **`garages`**: WAJIB pakai `owner: user._id` (`ObjectId`).
2. **`points.totalPoints` = Poin Penalti (BUKAN Prestasi)**:
   - Skala `0–50`, nilai ideal `0` (minimum `0`, tidak boleh negatif). `<10` Aman, `10–24` Penalty 1, `25–49` Penalty 2, `≥50` Penalty 3.
3. **`garages` (`safeboxStock` & Biaya Operasional NC)**:
   - `safeboxStock` adalah **jumlah tiket hapus penalti** (1 tiket = 1 poin), BUKAN saldo NC.
   - Kapasitas maks tiket: $10 + (\text{safeboxLevel} - 1) \times 5$.
   - `fuelTankLevel = max(1, (fuelCapacity - 1000) / 1000)`; `operational_cost = fleet_operational_cost + fuel_operational_cost + safebox_operational_cost`.
4. **`fleets` (`wear.unfix_*` & `maintenance.*`)**:
   - `wear.unfix_{engine,transmission,brakes,tires}` **SUDAH dalam skala 0–100%** (contoh `2.84` = `2.84%`).
   - `maintenance.{engine,tires,transmission,brakes}` (`50000`, `20000`, `70000`, `35000`) adalah **Target Odometer Servis Berikutnya (km)**; gunakan `last_maintenance.*` untuk titik servis terakhir.
   - `status` enum: `["active", "inactive", "onservice", "need_maintenance"]`.
   - Odometer armada (`fleet.odometer`) hanya bertambah akumulatif melalui penutupan job resmi (`processJobComplete`), tidak pernah di-overwrite dari odometer in-game.
5. **`currencies` & Diskon Penalti Kumulatif**:
   - Field saldo utama di DB bernama **`totalNC`** (endpoint `/me` mengembalikan `totalNC` dan `totalNc`).
   - Base tebus penalti `3000 NC`; diskon kumulatif: Server Booster (`-500 NC`) + Nismara+ Aktif (`-500 NC`) = hingga `-1000 NC` (`2000 NC/poin`).
6. **`jobhistories` & Anti-Farming**:
   - `provider: "nismara"`, `jobId` sekuensial (`"1"`, `"2"`, ...) via `getNextJobId()`, `status` / `jobStatus`: `ONGOING` → `COMPLETED` / `CANCELED`.
   - Cap jarak tempuh `+25%` dari `plannedDistanceKm` & akumulasi damage; selalu kecualikan `routePath` (`{ projection: { routePath: 0 } }`) pada query non-map agar payload ringan.
   - Batasi array `routePath` (breadcrumb polyline) maksimal 15.000 titik (<200 KB/dokumen).
7. **`changelogs`**:
   - Produk valid: `web`, `natasya`, `tracker`; field `status: "published"`, `sections: { added, improved, fixed }`. Penulisan teks wajib non-teknis untuk driver.

---

## 4. Perintah Operasional

```bash
# Development
npm run dev

# Production (PM2 24/7)
npm run pm2:start
npm run pm2:restart
npm run pm2:reload
npm run pm2:logs
npm run pm2:monit
```

---

## 5. Aturan Kritis: DO & DON'T

- **DO**: Autentikasi setiap request secara independen via `Authorization: Bearer <token>` / `x-tracker-token` + validasi HMAC-SHA256 & status device (`revoked`).
- **DO**: Pertahankan fallback *In-Memory Map Store* di `src/config/redis.js` agar server tetap berjalan saat Redis lokal tidak aktif.
- **DO**: Arahkan endpoint updater (`/api/tracker/version`, `/api/tracker/update.json`) ke `RELEASES_BASE_URL` (default `https://releases.nismara.web.id` — Cloudflare R2), bukan GitHub Releases private.
- **DO**: Verifikasi sintaks (`node --check`) sebelum commit & deploy ke VPS.
- **DON'T**: **JANGAN PERNAH** simpan variabel global `lastAuthenticatedUser` atau bypass `isLocalRequest` (di balik reverse proxy Nginx/Cloudflare, semua `req.ip` terlihat seperti `127.0.0.1` dan akan membocorkan sesi antar-driver!).
- **DON'T**: **JANGAN** kembalikan dokumen besar `routePath` di endpoint daftar job non-map.
- **DON'T**: **JANGAN** hardcode kredensial/token atau mengubah skema koleksi yang mematahkan kompatibilitas Website Transport dan Bot Natasya.

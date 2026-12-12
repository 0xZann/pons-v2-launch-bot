# Pons V2 Launch Bot

Bot Telegram buat launch token di **Pons V2** (Robinhood Chain, chain id 4663).
Bot cuma bisa dipakai user Telegram yang ID-nya lu masukin di `.env`, dan launch pakai wallet bot sendiri.

## Fitur

- **Menu:** `/start` atau `/menu` nampilin tombol (Launch, Wallet, Claim, Wallet baru, Import, Track, Kirim). Semua perintah juga ada di tombol **Menu** di samping kolom chat Telegram
- **`/send`**: kirim ETH, USDG, PONS, atau token apa aja (paste CA) dari wallet bot ke address lain. Bisa ketik `max` buat kirim semua (buat ETH otomatis disisain buat gas). Ada layar konfirmasi + tombol 👛 Ganti wallet sebelum kirim
- `/track CA [CA_curve]`: daftarin token yang di-launch sebelum fitur claim ada, biar tombol Sweep-nya muncul di `/claim`

- `/launch`: wizard 11 langkah (nama, ticker, logo, deskripsi, X, Telegram, website, creator tax, **pair**, dev buy, wallet bebas snipe tax)
- **Pilihan pair:** tombol cepat ETH / USDG / PONS, atau paste CA token pair lain. Bot ngecek on-chain apakah pair itu di-approve Pons. Untuk pair ERC-20, dev buy otomatis approve token dulu; fee launch tetap dibayar pakai ETH
- Logo bisa berupa link gambar, atau foto langsung kalau `PINATA_JWT` diisi (otomatis upload ke IPFS)
- Dev buy di transaksi yang sama (router `launchAndBuy`), jadi wallet dev otomatis bebas snipe tax
- Sampai 31 wallet bundle bebas snipe tax
- Tombol buyback ON/OFF sebelum konfirmasi
- Fee launch, launch config, dan economics dibaca langsung dari kontrak. Transaksi disimulasi dulu, jadi kalau bakal gagal, bot kasih tau alasannya tanpa buang gas
- **Multi-wallet:** `/wallets` buat lihat semua wallet (saldo + status izin Pons) dan pilih yang aktif. `/newwallet nama` bikin wallet baru, `/importwallet nama` import private key (pesannya langsung dihapus bot), `/renamewallet` ganti nama. Tombol 🔑 nampilin private key buat backup (kehapus sendiri setelah 60 detik), tombol 🗑 buat hapus wallet
- **`/claim`**: lihat creator fee yang siap di-claim di escrow Pons buat tiap wallet, terus claim pakai 1 tap. Fee yang masih nyangkut di curve token (sebelum graduate) bisa di-sweep pakai tombol 🧹
- **👛 Wallet:** tiap wallet nampilin token apa aja yang udah di-deploy dari wallet itu (yang di-launch lewat bot atau di-/track), bisa di-tap ke explorer
- **Harga USD:** saldo wallet (ETH, USDG, PONS + total per wallet & semua wallet), fee siap claim, coin di 💼 Coin saya, jumlah kirim, notif transfer masuk, dev buy & fee launch ditampilin juga dalam USD. Harga ETH dari Coinbase/CoinGecko, token Robinhood Chain dari DexScreener, di-cache 60 detik. Cuma buat tampilan, nggak dipakai buat ngitung transaksi. Token yang belum ada di DexScreener nggak dikasih angka $
- Di layar konfirmasi launch ada tombol **👛 Ganti wallet** buat milih wallet yang dipakai launch itu

## Setup

1. Bikin bot di @BotFather, ambil tokennya.
2. `npm install`
3. `cp .env.example .env`, lalu isi `BOT_TOKEN`, `ALLOWED_USER_IDS`, dan `WALLET_SECRET` (string acak panjang).
4. `npm start`, terus di Telegram ketik `/newwallet` atau `/importwallet`.
5. Isi wallet itu dengan ETH di Robinhood Chain (fee launch sekitar 0.0005 ETH + gas + dev buy).

## Hosting

Bot ini proses Node yang jalan terus (long polling), jadi **nggak bisa di Vercel**.
Pakai VPS, Railway, Render (Background Worker), atau Fly.io. Start command: `npm start`.

**Penting di Railway:** filesystem kehapus tiap redeploy. Biar wallet yang dibikin lewat Telegram nggak ilang, tambahin **Volume** (klik kanan service → Attach Volume, mount path `/data`) lalu isi variable `DATA_DIR=/data`.

## Catatan penting

- **Whitelist:** factory Pons punya gate `canLaunch(address)`. Kalau public launch lagi ditutup, wallet bot harus di-whitelist dulu sama tim Pons. Cek pakai `/wallet`.
- Creator fee dibayar dalam aset pair. `/claim` nampilin dan nge-claim saldo ETH maupun token pair (USDG, PONS, dll).
- Kontrak yang dipakai:
  - Factory `0x7eD598BcEf8bd9Edd8C97A195C6d13f40801EC7e`
  - Router `0xe33E9E479dF8802cb0866d5d05258bEc4cF62948`
- Jangan pernah commit file `.env`.
- Private key yang dikirim lewat Telegram tetap lewat server Telegram. Pakai wallet khusus bot, jangan wallet utama.

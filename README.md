# Pons V2 Launch Bot

Bot Telegram buat launch token di **Pons V2** (Robinhood Chain, chain id 4663).
Bot cuma bisa dipakai user Telegram yang ID-nya lu masukin di `.env`, dan launch pakai wallet bot sendiri.

## Fitur

- `/launch`: wizard 10 langkah (nama, ticker, logo, deskripsi, X, Telegram, website, creator tax, dev buy, wallet bebas snipe tax)
- Logo bisa berupa link gambar, atau foto langsung kalau `PINATA_JWT` diisi (otomatis upload ke IPFS)
- Dev buy di transaksi yang sama (router `launchAndBuy`), jadi wallet dev otomatis bebas snipe tax
- Sampai 31 wallet bundle bebas snipe tax
- Tombol buyback ON/OFF sebelum konfirmasi
- Fee launch, launch config, dan economics dibaca langsung dari kontrak. Transaksi disimulasi dulu, jadi kalau bakal gagal, bot kasih tau alasannya tanpa buang gas
- `/wallet`: alamat, saldo, dan status `canLaunch` dari Pons

## Setup

1. Bikin bot di @BotFather, ambil tokennya.
2. `npm install`
3. `cp .env.example .env`, lalu isi `BOT_TOKEN`.
4. `npm run wallet`: bikin wallet baru khusus bot, lalu masukin private key-nya ke `PRIVATE_KEY`.
5. Isi wallet itu dengan ETH di Robinhood Chain (fee launch sekitar 0.0005 ETH + gas + dev buy).
6. `npm start`, kirim `/myid` ke bot, masukin ID-nya ke `ALLOWED_USER_IDS`, lalu restart.

## Hosting

Bot ini proses Node yang jalan terus (long polling), jadi **nggak bisa di Vercel**.
Pakai VPS, Railway, Render (Background Worker), atau Fly.io. Start command: `npm start`.

## Catatan penting

- **Whitelist:** factory Pons punya gate `canLaunch(address)`. Kalau public launch lagi ditutup, wallet bot harus di-whitelist dulu sama tim Pons. Cek pakai `/wallet`.
- Pair saat ini ETH saja.
- Kontrak yang dipakai:
  - Factory `0x7eD598BcEf8bd9Edd8C97A195C6d13f40801EC7e`
  - Router `0xe33E9E479dF8802cb0866d5d05258bEc4cF62948`
- Jangan pernah commit file `.env`.

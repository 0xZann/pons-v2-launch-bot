import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { Bot, InlineKeyboard } from 'grammy';
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  decodeEventLog,
  formatEther,
  getAddress,
  http,
  isAddress,
  parseEther,
  toFunctionSelector,
  zeroAddress,
  erc20Abi,
  formatUnits,
  parseUnits,
  BaseError,
  ContractFunctionRevertedError,
} from 'viem';
import { PONS, factoryAbi, routerAbi, launchTokenWithExemptions, launchAndBuy, escrowAbi, curveAbi, pairAbi, escrowTokenAbi, PRESET_PAIRS, curveTradeAbi } from './abi.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createWalletStore } from './wallets.js';
import { createPriceFeed, fmtUsd, usdTag } from './prices.js';

// ---------- config ----------
const {
  BOT_TOKEN,
  PRIVATE_KEY = '',
  PRIVATE_KEYS = '',
  WALLET_SECRET = '',
  DATA_DIR = './data',
  ALLOWED_USER_IDS = '',
  FEE_RECIPIENT = '',
  PINATA_JWT = '',
  RPC_URL = 'https://rpc.mainnet.chain.robinhood.com',
  EXPLORER_URL = 'https://robinhoodchain.blockscout.com',
} = process.env;

if (!BOT_TOKEN) throw new Error('BOT_TOKEN belum diisi di .env');
if (!WALLET_SECRET) console.warn('⚠️ WALLET_SECRET kosong, enkripsi wallet pakai BOT_TOKEN. Kalau token bot diganti, wallet tersimpan nggak bisa dibuka.');

const allowed = new Set(
  ALLOWED_USER_IDS.split(',').map((s) => s.trim()).filter(Boolean),
);

const robinhood = defineChain({
  id: 4663,
  name: 'Robinhood Chain',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: { default: { name: 'Blockscout', url: EXPLORER_URL } },
});

const pub = createPublicClient({ chain: robinhood, transport: http(RPC_URL, { timeout: 8_000, retryCount: 1 }) });
const store = createWalletStore({
  dataDir: DATA_DIR,
  secret: WALLET_SECRET || BOT_TOKEN,
  envKeys: [PRIVATE_KEY, ...PRIVATE_KEYS.split(',')].map((k) => k.trim()).filter(Boolean),
});
const fixedFeeRecipient = FEE_RECIPIENT && isAddress(FEE_RECIPIENT) ? getAddress(FEE_RECIPIENT) : null;
const feeRecipientFor = (address) => fixedFeeRecipient || address;
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const USDG = PRESET_PAIRS.find((p) => p.symbol === 'USDG')?.address;
const prices = createPriceFeed({ stableTokens: USDG ? [USDG] : [] });
const presetTokens = PRESET_PAIRS.filter((p) => p.address !== zeroAddress).map((p) => getAddress(p.address));
const presetDecimals = new Map();
async function presetAssets() {
  for (const a of presetTokens) {
    if (!presetDecimals.has(a)) {
      const d = await pub.readContract({ address: a, abi: erc20Abi, functionName: 'decimals' }).catch(() => null);
      if (d !== null) presetDecimals.set(a, Number(d));
    }
  }
  return PRESET_PAIRS.filter((p) => p.address !== zeroAddress).map((p) => ({ address: getAddress(p.address), symbol: p.symbol, decimals: presetDecimals.get(getAddress(p.address)) ?? 18 }));
}

// launches made by this bot (used to find curves to sweep)
const launchesFile = join(DATA_DIR, 'launches.json');
const loadLaunches = () => {
  try {
    return existsSync(launchesFile) ? JSON.parse(readFileSync(launchesFile, 'utf8')) : [];
  } catch {
    return [];
  }
};
function saveLaunch(entry) {
  const all = loadLaunches();
  all.push(entry);
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(launchesFile, JSON.stringify(all, null, 2));
}

// ---------- helpers ----------
const esc = (s = '') => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const bytes = (s) => Buffer.byteLength(s, 'utf8');
const addrLink = (a) => `<a href="${EXPLORER_URL}/address/${a}">${a}</a>`;
const txLink = (h) => `<a href="${EXPLORER_URL}/tx/${h}">lihat tx</a>`;

function explainError(err) {
  if (err instanceof BaseError) {
    const revert = err.walk((e) => e instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) {
      const name = revert.data?.errorName;
      const map = {
        NotWhitelisted: 'Wallet bot belum di-whitelist Pons (public launch lagi ditutup).',
        NotApprovedLauncher: 'Wallet bot bukan launcher yang di-approve Pons.',
        LaunchEconomicsMismatch: 'Terms launch berubah barusan. Coba /launch ulang.',
        LaunchConfigDisabled: 'Launch config lagi dimatiin Pons.',
        MetadataTooLong: 'Nama/simbol/logo/deskripsi kepanjangan.',
        ExemptionListTooLong: 'Wallet exemption kebanyakan (maks 31).',
        CreatorTaxTooHigh: 'Creator tax maksimal 10%.',
        LaunchFeeNotPaid: 'Fee launch nggak pas.',
        NativeValueMismatch: 'Jumlah ETH yang dikirim nggak pas.',
        InvalidTokenParams: 'Nama atau simbol kosong.',
      };
      if (name) return map[name] || `Revert: ${name}`;
    }
    return err.shortMessage || err.message;
  }
  return err?.message || String(err);
}

async function pickLaunchConfig() {
  const count = await pub.readContract({ address: PONS.factory, abi: factoryAbi, functionName: 'launchConfigCount' });
  for (let i = 0n; i < count; i++) {
    const cfg = await pub.readContract({ address: PONS.factory, abi: factoryAbi, functionName: 'getLaunchConfig', args: [i] });
    if (cfg.enabled) return i;
  }
  throw new Error('Nggak ada launch config yang aktif di Pons sekarang.');
}

async function checkCanLaunch(address) {
  try {
    return await pub.readContract({ address: PONS.factory, abi: factoryAbi, functionName: 'canLaunch', args: [address] });
  } catch {
    return null; // function not readable — skip the check, simulation will catch it
  }
}

async function uploadToPinata(fileUrl, filename) {
  const img = await fetch(fileUrl);
  if (!img.ok) throw new Error('Gagal download foto dari Telegram');
  const blob = await img.blob();
  const auth = { Authorization: `Bearer ${PINATA_JWT}` };

  // 1) Pinata V3 API (key with Files: Write)
  const v3 = new FormData();
  v3.append('file', blob, filename);
  v3.append('network', 'public');
  const r3 = await fetch('https://uploads.pinata.cloud/v3/files', { method: 'POST', headers: auth, body: v3 });
  if (r3.ok) {
    const j = await r3.json();
    const cid = j?.data?.cid;
    if (cid) return `https://gateway.pinata.cloud/ipfs/${cid}`;
  }

  // 2) Legacy API (key with pinFileToIPFS or Admin)
  const legacy = new FormData();
  legacy.append('file', blob, filename);
  const rl = await fetch('https://api.pinata.cloud/pinning/pinFileToIPFS', { method: 'POST', headers: auth, body: legacy });
  if (rl.ok) {
    const j = await rl.json();
    return `https://gateway.pinata.cloud/ipfs/${j.IpfsHash}`;
  }

  const body = await rl.text().catch(() => '');
  console.error('Pinata upload failed', r3.status, rl.status, body.slice(0, 300));
  throw new Error(
    `Upload Pinata gagal (${r3.status}/${rl.status}). Cek izin API key: nyalain Files → Write (V3) atau Admin. Sementara kirim link gambar aja.`,
  );
}

// ---------- pair assets ----------
const ETH_PAIR = { address: zeroAddress, symbol: 'ETH', decimals: 18 };
const pairCache = new Map();

async function resolvePair(input) {
  const t = input.trim();
  const preset = PRESET_PAIRS.find((p) => p.symbol.toLowerCase() === t.replace(/^\$/, '').toLowerCase());
  const address = preset ? getAddress(preset.address) : isAddress(t) ? getAddress(t) : null;
  if (!address) throw new Error('Ketik ETH / USDG / PONS atau paste CA token pair-nya.');
  if (address === zeroAddress) return ETH_PAIR;
  if (pairCache.has(address)) return pairCache.get(address);

  const approved = await pub
    .readContract({ address: PONS.factory, abi: pairAbi, functionName: 'approvedPairTokens', args: [address] })
    .catch(() => false);
  if (!approved) throw new Error('Token ini belum di-approve Pons sebagai pair.');
  const [phantomQuote, graduationThreshold, decimals] = await pub.readContract({
    address: PONS.factory,
    abi: pairAbi,
    functionName: 'pairTokenEconomics',
    args: [address],
  });
  if (!phantomQuote || !graduationThreshold) throw new Error('Pair ini belum aktif di Pons (economics kosong).');
  const symbol = await pub.readContract({ address, abi: erc20Abi, functionName: 'symbol' }).catch(() => preset?.symbol || short(address));
  const pair = { address, symbol, decimals: Number(decimals) };
  pairCache.set(address, pair);
  return pair;
}

const fmtUnits = (v, dec = 18) => {
  const n = Number(formatUnits(v, dec));
  return n === 0 ? '0' : n < 0.000001 ? '~0' : n.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
};

// ---------- launch wizard ----------
const SKIP = new Set(['skip', '-', 'no', 'none']);

const STEPS = [
  {
    key: 'name',
    ask: '<b>Nama token</b>? (maks 64 byte)',
    parse: (t) => {
      if (!t || bytes(t) > 64) throw new Error('Nama wajib diisi, maks 64 byte.');
      return t;
    },
  },
  {
    key: 'symbol',
    ask: '<b>Ticker</b>? (tanpa $, maks 16 byte)',
    parse: (t) => {
      const s = t.replace(/^\$/, '').toUpperCase();
      if (!s || bytes(s) > 16) throw new Error('Ticker wajib diisi, maks 16 byte.');
      return s;
    },
  },
  {
    key: 'logo',
    ask: () =>
      PINATA_JWT
        ? 'Kirim <b>foto logo</b> (atau link gambar https://...).'
        : 'Kirim <b>link gambar logo</b> (https://..., maks 512 byte).',
    photo: true,
    parse: (t) => {
      if (!/^(https?:\/\/|ipfs:\/\/)/i.test(t) || bytes(t) > 512) throw new Error('Kirim link gambar yang valid (https:// atau ipfs://).');
      return t;
    },
  },
  {
    key: 'description',
    ask: '<b>Deskripsi</b>? (ketik skip kalau kosong)',
    optional: true,
    parse: (t) => {
      if (bytes(t) > 2048) throw new Error('Deskripsi maks 2048 byte.');
      return t;
    },
  },
  { key: 'twitter', ask: 'Link <b>X/Twitter</b>? (skip kalau nggak ada)', optional: true, parse: social },
  { key: 'telegram', ask: 'Link <b>Telegram</b>? (skip kalau nggak ada)', optional: true, parse: social },
  { key: 'website', ask: 'Link <b>Website</b>? (skip kalau nggak ada)', optional: true, parse: social },
  {
    key: 'tax',
    ask: '<b>Creator tax</b> per trade dalam persen (0–10). Contoh: 0, 1, 2.5',
    parse: (t) => {
      const n = Number(t.replace('%', '').replace(',', '.'));
      if (!Number.isFinite(n) || n < 0 || n > 10) throw new Error('Isi angka 0 sampai 10.');
      return Math.round(n * 100); // bps
    },
  },
  {
    key: 'pair',
    ask: '<b>Pair</b> token-nya pakai apa? Tap tombol di bawah, atau paste CA token pair lain.\nCreator fee nanti dibayar dalam aset pair ini.',
    keyboard: () => {
      const kb = new InlineKeyboard();
      PRESET_PAIRS.forEach((p) => kb.text(p.symbol, `pair:${p.symbol}`));
      return kb;
    },
    parse: (t) => resolvePair(t),
  },
  {
    key: 'buyWei',
    ask: (d) => `<b>Dev buy</b> berapa ${esc(d.pair.symbol)}? (0 kalau nggak beli). Contoh: ${d.pair.symbol === 'ETH' ? '0.05' : '100'}`,
    parse: (t, d) => {
      const v = t.replace(',', '.');
      if (!/^\d*\.?\d+$/.test(v)) throw new Error(`Isi angka ${d.pair.symbol}, contoh 0.05`);
      return parseUnits(v, d.pair.decimals);
    },
  },
  {
    key: 'exempt',
    ask: 'Wallet yang <b>bebas snipe tax</b> (bundle), pisahkan pakai spasi/koma, maks 31. Ketik skip kalau nggak ada.',
    optional: true,
    parse: (t) => {
      const list = t.split(/[\s,]+/).filter(Boolean);
      if (list.length > 31) throw new Error('Maksimal 31 wallet.');
      const bad = list.find((a) => !isAddress(a));
      if (bad) throw new Error(`Address nggak valid: ${bad}`);
      return [...new Set(list.map((a) => getAddress(a)))];
    },
  },
];

function social(t) {
  if (bytes(t) > 256) throw new Error('Link maks 256 byte.');
  return t;
}

const sessions = new Map(); // chatId -> { step, data, busy }

function askStep(ctx, s) {
  const step = STEPS[s.step];
  const body = typeof step.ask === 'function' ? step.ask(s.data) : step.ask;
  const text = `${s.step + 1}/${STEPS.length} · ${body}`;
  return ctx.reply(text, { parse_mode: 'HTML', reply_markup: step.keyboard ? step.keyboard(s.data) : undefined });
}

async function advance(ctx, s) {
  s.step += 1;
  if (s.step < STEPS.length) return askStep(ctx, s);
  const pa = s.data.pair.address === zeroAddress ? null : s.data.pair.address;
  s.data.px = await prices.snapshot(pa ? [pa] : []).catch(() => null);
  return ctx.reply(summary(s.data), {
    parse_mode: 'HTML',
    reply_markup: confirmKeyboard(s.data),
    link_preview_options: { is_disabled: true },
  });
}

function summary(d) {
  const w = store.get(d.wallet);
  const tax = (d.tax / 100).toFixed(2).replace(/\.00$/, '');
  return [
    '<b>Cek lagi sebelum launch</b>',
    '',
    `Nama: <b>${esc(d.name)}</b>`,
    `Ticker: <b>$${esc(d.symbol)}</b>`,
    `Logo: ${esc(d.logo)}`,
    `Deskripsi: ${esc(d.description) || '-'}`,
    `X: ${esc(d.twitter) || '-'}`,
    `Telegram: ${esc(d.telegram) || '-'}`,
    `Website: ${esc(d.website) || '-'}`,
    `Creator tax: ${tax}%`,
    `Buyback: ${d.buyback ? 'ON' : 'OFF'}`,
    `Pair: <b>${esc(d.pair.symbol)}</b>${d.pair.address === zeroAddress ? '' : ` <code>${short(d.pair.address)}</code>`}`,
    `Dev buy: ${fmtUnits(d.buyWei, d.pair.decimals)} ${esc(d.pair.symbol)}${d.px && d.buyWei > 0n ? usdTag(d.px.usdOf(d.pair.address === zeroAddress ? null : d.pair.address, d.buyWei, d.pair.decimals)) : ''}`,
    `Bebas snipe tax: ${d.exempt.length} wallet`,
    `Wallet launch: <b>${esc(w?.name || '-')}</b> <code>${w ? short(w.address) : '-'}</code>`,
    `Fee ke: <code>${w ? feeRecipientFor(w.address) : '-'}</code>`,
    '',
    'Launch fee (ETH) dibaca langsung dari kontrak.',
  ].join('\n');
}

function confirmKeyboard(d) {
  const kb = new InlineKeyboard().text(d.buyback ? 'Buyback: ON' : 'Buyback: OFF', 'launch:buyback');
  if (store.list().length > 1) kb.text('👛 Ganti wallet', 'launch:wallet');
  return kb
    .row()
    .text('🚀 Launch', 'launch:go')
    .text('Batal', 'launch:cancel');
}

async function doLaunch(d) {
  const w = store.get(d.wallet);
  if (!w) throw new Error('Wallet launch nggak ditemukan. Pilih lagi di /wallets.');
  const account = w.account;
  const wallet = createWalletClient({ account, chain: robinhood, transport: http(RPC_URL) });
  const [fee, configId] = await Promise.all([
    pub.readContract({ address: PONS.factory, abi: factoryAbi, functionName: 'launchFee' }),
    pickLaunchConfig(),
  ]);
  const economics = await pub.readContract({
    address: PONS.factory,
    abi: factoryAbi,
    functionName: 'previewLaunchEconomics',
    args: [configId, d.pair.address],
  });

  const params = {
    name: d.name,
    symbol: d.symbol,
    logo: d.logo,
    description: d.description,
    socials: { twitter: d.twitter, telegram: d.telegram, discord: '', website: d.website, farcaster: '' },
    creatorFeeRecipient: feeRecipientFor(account.address),
    creatorTaxBps: d.tax,
    buybackEnabled: d.buyback,
    expectedEconomics: economics,
    salt: `0x${randomBytes(32).toString('hex')}`,
  };

  const isEth = d.pair.address === zeroAddress;
  let request;
  if (d.buyWei > 0n && !isEth) {
    // ERC-20 pair: router pulls quoteIn, so check balance and approve first
    const bal = await pub.readContract({ address: d.pair.address, abi: erc20Abi, functionName: 'balanceOf', args: [account.address] });
    if (bal < d.buyWei) throw new Error(`Saldo ${d.pair.symbol} kurang (punya ${fmtUnits(bal, d.pair.decimals)}).`);
    const allowance = await pub.readContract({ address: d.pair.address, abi: erc20Abi, functionName: 'allowance', args: [account.address, PONS.router] });
    if (allowance < d.buyWei) {
      const { request: approveReq } = await pub.simulateContract({
        account,
        address: d.pair.address,
        abi: erc20Abi,
        functionName: 'approve',
        args: [PONS.router, d.buyWei],
      });
      const ah = await wallet.writeContract(approveReq);
      await pub.waitForTransactionReceipt({ hash: ah });
    }
  }
  if (d.buyWei > 0n) {
    // Launch + dev buy in one tx. The recipient is exempt from snipe tax automatically.
    ({ request } = await pub.simulateContract({
      account,
      address: PONS.router,
      abi: routerAbi,
      functionName: 'launchAndBuy',
      args: [params, configId, d.pair.address, d.buyWei, 0n, account.address, d.exempt],
      value: isEth ? fee + d.buyWei : fee,
    }));
  } else {
    ({ request } = await pub.simulateContract({
      account,
      address: PONS.factory,
      abi: factoryAbi,
      functionName: 'launchToken',
      args: [params, configId, d.pair.address, d.exempt],
      value: fee,
    }));
  }

  const hash = await wallet.writeContract(request);
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`Transaksi gagal: ${hash}`);

  let token;
  let curve;
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== PONS.factory.toLowerCase()) continue;
    try {
      const ev = decodeEventLog({ abi: factoryAbi, data: log.data, topics: log.topics });
      if (ev.eventName === 'TokenLaunched') {
        token = ev.args.token;
        curve = ev.args.curve;
        break;
      }
    } catch {
      /* other event */
    }
  }
  return { hash, token, curve, fee };
}

// ---------- bot ----------
const bot = new Bot(BOT_TOKEN);

bot.command('myid', (ctx) => ctx.reply(`ID Telegram lu: ${ctx.from?.id}`));

bot.use(async (ctx, next) => {
  const id = String(ctx.from?.id ?? '');
  if (!allowed.has(id)) {
    if (ctx.chat?.type === 'private') await ctx.reply('Bot ini private. Kirim /myid lalu masukin ID-nya ke ALLOWED_USER_IDS.');
    return;
  }
  return next();
});

function menuKeyboard() {
  return new InlineKeyboard()
    .text('🚀 Launch token', 'm:launch')
    .row()
    .text('👛 Wallet', 'm:wallets')
    .text('💸 Claim fee', 'm:claim')
    .row()
    .text('➕ Wallet baru', 'm:new')
    .text('📥 Import wallet', 'm:import')
    .row()
    .text('💼 Coin saya', 'm:holdings')
    .text('📌 Track token', 'm:track')
    .row()
    .text('📤 Kirim ETH / token', 'm:send');
}

async function startCmd(ctx) {
  const w = store.getActive();
  let balLine = '';
  if (w) {
    const [bal, px] = await Promise.all([pub.getBalance({ address: w.address }).catch(() => null), prices.snapshot()]);
    if (bal !== null) balLine = `\nSaldo: <b>${fmtUnits(bal)} ETH</b>${usdTag(px.usdOf(null, bal))}`;
    if (px.eth) balLine += `\n<i>1 ETH ≈ ${fmtUsd(px.eth)}</i>`;
  }
  const lines = [
    '<b>Pons V2 Launcher</b> · Robinhood Chain',
    '',
    w ? `Wallet aktif: <b>${esc(w.name)}</b> <code>${short(w.address)}</code>${balLine}` : 'Belum ada wallet. Tap ➕ Wallet baru dulu.',
    '',
    'Pilih menu di bawah, atau buka tombol <b>Menu</b> di samping kolom chat.',
  ];
  return ctx.reply(lines.join('\n'), { parse_mode: 'HTML', reply_markup: menuKeyboard() });
}

bot.command(['start', 'menu'], startCmd);

// ---------- wallet management ----------
const pendingImport = new Map(); // chatId -> name

async function walletsView() {
  const list = store.list();
  const active = store.getActive();
  if (!list.length) {
    return {
      text: 'Belum ada wallet.\n\n/newwallet nama — bikin wallet baru\n/importwallet nama — import private key',
      kb: undefined,
    };
  }
  const [assets, px] = await Promise.all([presetAssets(), prices.snapshot(presetTokens)]);
  // Tokens deployed (or /track-ed) per wallet, newest first, one entry per token.
  const deployed = new Map();
  for (const l of [...loadLaunches()].reverse()) {
    if (!l.wallet || !l.token) continue;
    const k = l.wallet.toLowerCase();
    if (!deployed.has(k)) deployed.set(k, []);
    const arr = deployed.get(k);
    if (!arr.some((x) => x.token.toLowerCase() === l.token.toLowerCase())) arr.push(l);
  }
  const deployLine = (addr) => {
    const arr = deployed.get(addr.toLowerCase()) || [];
    if (!arr.length) return '\n🚀 Deploy: <i>belum ada</i>';
    const MAX = 8;
    const shown = arr.slice(0, MAX).map((l) => `<a href="${EXPLORER_URL}/token/${l.token}">$${esc(l.symbol || short(l.token))}</a>`);
    const more = arr.length > MAX ? ` +${arr.length - MAX} lagi` : '';
    return `\n🚀 Deploy (${arr.length}): ${shown.join(', ')}${more}`;
  };
  let grand = 0;
  let grandKnown = false;
  const rows = await mapLimit(list, 4, async (w) => {
      const [bal, can, ...tokBals] = await Promise.all([
        pub.getBalance({ address: w.address }).catch(() => null),
        checkCanLaunch(w.address),
        ...assets.map((a) => pub.readContract({ address: a.address, abi: erc20Abi, functionName: 'balanceOf', args: [w.address] }).catch(() => null)),
      ]);
      const gate = can === null ? '?' : can ? '✅' : '❌';
      const mark = active?.address === w.address ? '👉 ' : '';
      let total = 0;
      let known = false;
      const add = (v) => {
        if (v != null) {
          total += v;
          known = true;
        }
      };
      const ethUsd = px.usdOf(null, bal);
      add(ethUsd);
      const parts = [`${bal === null ? '?' : fmtUnits(bal)} ETH${usdTag(ethUsd)}`];
      assets.forEach((a, i) => {
        const b = tokBals[i];
        if (!b) return;
        const v = px.usdOf(a.address, b, a.decimals);
        add(v);
        parts.push(`${fmtUnits(b, a.decimals)} ${esc(a.symbol)}${usdTag(v)}`);
      });
      if (known) {
        grand += total;
        grandKnown = true;
      }
      const totalLine = known && parts.length > 1 ? `\nTotal: <b>${fmtUsd(total)}</b>` : '';
      return `${mark}<b>${esc(w.name)}</b>${w.source === 'env' ? ' (env)' : ''}\n<code>${w.address}</code>\n${parts.join(' · ')}${totalLine}${deployLine(w.address)}\nIzin Pons ${gate}`;
  });
  const footer = [];
  if (grandKnown && list.length > 1) footer.push(`💰 Total semua wallet: <b>${fmtUsd(grand)}</b>`);
  if (px.eth) footer.push(`<i>1 ETH ≈ ${fmtUsd(px.eth)}</i>`);
  const kb = new InlineKeyboard();
  for (const w of list) {
    const isActive = active?.address === w.address;
    kb.text(`${isActive ? '✅' : 'Pakai'} ${w.name}`.slice(0, 40), `w:use:${w.address}`);
    kb.text('🔑', `w:key:${w.address}`);
    if (w.source === 'chat') kb.text('🗑', `w:del:${w.address}`);
    kb.row();
  }
  return {
    text: `<b>Wallet</b> (👉 = aktif)\n\n${rows.join('\n\n')}${footer.length ? `\n\n${footer.join('\n')}` : ''}\n\n/newwallet · /importwallet · /renamewallet`,
    kb,
  };
}

async function showWallets(ctx, edit = false) {
  try {
    const v = await withTimeout(walletsView());
    const opts = { parse_mode: 'HTML', reply_markup: v.kb, link_preview_options: { is_disabled: true } };
    const visible = (t) => t.replace(/<[^>]+>/g, '').replace(/&(lt|gt|amp);/g, '_').length;
    if (visible(v.text) > 3800) {
      // Too long for one Telegram message: split on wallet blocks, keyboard goes on the last one.
      const chunks = [''];
      for (const block of v.text.split('\n\n')) {
        const cur = chunks[chunks.length - 1];
        if (cur && visible(cur) + visible(block) > 3500) chunks.push(block);
        else chunks[chunks.length - 1] = cur ? `${cur}\n\n${block}` : block;
      }
      for (let i = 0; i < chunks.length; i++) {
        const last = i === chunks.length - 1;
        await ctx.reply(chunks[i], last ? opts : { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
      }
      return;
    }
    if (edit) return await ctx.editMessageText(v.text, opts).catch((e) => {
      if (!/not modified/.test(e.message)) throw e;
    });
    return await ctx.reply(v.text, opts);
  } catch (e) {
    console.error('wallets error:', e);
    return ctx.reply(`❌ Gagal buka wallet: ${esc(e.shortMessage || e.description || e.message)}`, { parse_mode: 'HTML' }).catch(() => {});
  }
}

bot.command(['wallet', 'wallets'], (ctx) => showWallets(ctx));

bot.command('newwallet', async (ctx) => {
  const w = store.generate(ctx.match?.trim() || undefined);
  await ctx.reply(
    `✅ Wallet baru: <b>${esc(w.name)}</b>\n<code>${w.address}</code>\n\nIsi ETH (Robinhood Chain) ke address ini. Backup private key-nya pakai tombol 🔑 di /wallets.`,
    { parse_mode: 'HTML' },
  );
});

bot.command('importwallet', async (ctx) => {
  pendingImport.set(ctx.chat.id, ctx.match?.trim() || undefined);
  await ctx.reply('Kirim private key-nya sekarang. Pesannya bakal langsung gua hapus. Ketik /cancel buat batal.');
});

bot.command('renamewallet', async (ctx) => {
  const name = ctx.match?.trim();
  const w = store.getActive();
  if (!w) return ctx.reply('Belum ada wallet.');
  if (!name) return ctx.reply('Pakai: /renamewallet nama baru  (ganti nama wallet yang aktif)');
  store.rename(w.address, name.slice(0, 32));
  await ctx.reply(`Nama wallet aktif sekarang: ${name.slice(0, 32)}`);
});

bot.callbackQuery(/^w:use:(0x[0-9a-fA-F]{40})$/, async (ctx) => {
  const w = store.setActive(ctx.match[1]);
  await ctx.answerCallbackQuery(`Aktif: ${w.name}`);
  await showWallets(ctx, true);
});

bot.callbackQuery(/^w:key:(0x[0-9a-fA-F]{40})$/, async (ctx) => {
  const w = store.get(ctx.match[1]);
  if (!w) return ctx.answerCallbackQuery('Wallet nggak ada.');
  await ctx.answerCallbackQuery();
  const msg = await ctx.reply(
    `🔑 <b>${esc(w.name)}</b>\n<code>${w.pk}</code>\n\nTap key di atas atau tombol 📋 buat langsung nyalin. Pesan ini kehapus otomatis dalam 60 detik.`,
    { parse_mode: 'HTML', reply_markup: new InlineKeyboard().add({ text: '📋 Salin private key', copy_text: { text: w.pk } }) },
  );
  setTimeout(() => ctx.api.deleteMessage(ctx.chat.id, msg.message_id).catch(() => {}), 60_000);
});

bot.callbackQuery(/^w:del:(0x[0-9a-fA-F]{40})$/, async (ctx) => {
  const w = store.get(ctx.match[1]);
  if (!w) return ctx.answerCallbackQuery('Wallet nggak ada.');
  await ctx.answerCallbackQuery();
  await ctx.reply(
    `Hapus <b>${esc(w.name)}</b> (<code>${short(w.address)}</code>)?\nPastikan private key udah di-backup dan saldonya udah dipindah.`,
    {
      parse_mode: 'HTML',
      reply_markup: new InlineKeyboard().text('Ya, hapus', `w:delok:${w.address}`).text('Batal', 'w:delno'),
    },
  );
});

bot.callbackQuery(/^w:delok:(0x[0-9a-fA-F]{40})$/, async (ctx) => {
  try {
    store.remove(ctx.match[1]);
    await ctx.answerCallbackQuery('Dihapus');
    await ctx.editMessageText('🗑 Wallet dihapus.');
  } catch (e) {
    await ctx.answerCallbackQuery(e.message);
  }
});

bot.callbackQuery('w:delno', async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.deleteMessage().catch(() => {});
});


// ---------- creator fee claim ----------
const claimTargets = new Map(); // id -> { wallet, token|null, symbol }
let claimSeq = 0;

function pairsToCheck() {
  const map = new Map();
  for (const p of PRESET_PAIRS) {
    if (p.address !== zeroAddress) map.set(getAddress(p.address), { address: getAddress(p.address), symbol: p.symbol, decimals: null });
  }
  for (const l of loadLaunches()) {
    if (l.pair && l.pair.address !== zeroAddress) map.set(getAddress(l.pair.address), { ...l.pair });
  }
  return [...map.values()];
}

// Run async jobs with at most `limit` in flight (keeps the RPC from rate-limiting us).
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const worker = async () => {
    while (i < items.length) {
      const k = i++;
      out[k] = await fn(items[k], k);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const pairDecimals = new Map();

async function claimView() {
  const wallets = store.list();
  if (!wallets.length) return { text: 'Belum ada wallet.', kb: undefined };
  const kb = new InlineKeyboard();
  const lines = ['<b>Creator fee</b>', ''];

  if (fixedFeeRecipient && !store.get(fixedFeeRecipient)) {
    lines.push(`⚠️ FEE_RECIPIENT diset ke <code>${short(fixedFeeRecipient)}</code> (bukan wallet bot), jadi fee token baru harus di-claim dari wallet itu.`, '');
  }

  const pairs = pairsToCheck();
  await Promise.all(
    pairs.map(async (p) => {
      if (p.decimals != null) return;
      if (!pairDecimals.has(p.address)) {
        const d = await pub.readContract({ address: p.address, abi: erc20Abi, functionName: 'decimals' }).catch(() => null);
        if (d !== null) pairDecimals.set(p.address, Number(d));
      }
      p.decimals = pairDecimals.get(p.address) ?? 18;
    }),
  );

  // Every on-chain read for this screen, run in parallel (max 12 at a time).
  const seenCurve = new Set();
  const launches = loadLaunches()
    .slice(-15)
    .filter((l) => (seenCurve.has(l.curve.toLowerCase()) ? false : seenCurve.add(l.curve.toLowerCase())));
  const jobs = [
    ...wallets.map((w) => () =>
      pub.readContract({ address: PONS.feeEscrow, abi: escrowAbi, functionName: 'balanceOf', args: [w.address] }).catch(() => null)),
    ...wallets.flatMap((w) =>
      pairs.map((p) => () =>
        pub.readContract({ address: PONS.feeEscrow, abi: escrowTokenAbi, functionName: 'balanceOfToken', args: [w.address, p.address] }).catch(() => 0n),
      ),
    ),
    ...launches.flatMap((l) => [
      () => pub.readContract({ address: l.curve, abi: curveAbi, functionName: 'quoteFeeBalance' }).catch(() => 0n),
      () => pub.readContract({ address: l.curve, abi: curveAbi, functionName: 'creatorTaxBalance' }).catch(() => 0n),
    ]),
  ];
  const [results, px] = await Promise.all([mapLimit(jobs, 12, (job) => job()), prices.snapshot(pairs.map((p) => p.address))]);
  const ethBals = results.slice(0, wallets.length);
  const tokBals = results.slice(wallets.length, wallets.length + wallets.length * pairs.length);
  const curveBals = results.slice(wallets.length + wallets.length * pairs.length);

  claimTargets.clear();
  const btnUsd = (v) => (v == null ? '' : ` ${fmtUsd(v)}`);
  let claimTotal = 0;
  let claimKnown = false;
  const addClaim = (v) => {
    if (v != null) {
      claimTotal += v;
      claimKnown = true;
    }
  };

  let emptyWallets = 0;
  wallets.forEach((w, wi) => {
    const ethBal = ethBals[wi];
    const parts = [];
    if (ethBal && ethBal > 0n) {
      const ethUsd = px.usdOf(null, ethBal);
      addClaim(ethUsd);
      parts.push(`${fmtUnits(ethBal)} ETH${usdTag(ethUsd)}`);
      const id = String(++claimSeq);
      claimTargets.set(id, { wallet: w.address, token: null, symbol: 'ETH' });
      kb.text(`💸 ${fmtUnits(ethBal)} ETH${btnUsd(ethUsd)} · ${w.name}`.slice(0, 60), `c:ct:${id}`).row();
    }
    pairs.forEach((p, pi) => {
      const bal = tokBals[wi * pairs.length + pi];
      if (!bal || bal <= 0n) return;
      const v = px.usdOf(p.address, bal, p.decimals);
      addClaim(v);
      parts.push(`${fmtUnits(bal, p.decimals)} ${esc(p.symbol)}${usdTag(v)}`);
      const id = String(++claimSeq);
      claimTargets.set(id, { wallet: w.address, token: p.address, symbol: p.symbol });
      kb.text(`💸 ${fmtUnits(bal, p.decimals)} ${p.symbol}${btnUsd(v)} · ${w.name}`.slice(0, 60), `c:ct:${id}`).row();
    });
    if (!parts.length) {
      if (ethBal === null) lines.push(`👛 <b>${esc(w.name)}</b> <code>${short(w.address)}</code>\nSiap claim: ? (RPC gagal, tap Refresh)`);
      else emptyWallets++;
      return;
    }
    lines.push(`👛 <b>${esc(w.name)}</b> <code>${short(w.address)}</code>\nSiap claim: <b>${parts.join(' + ')}</b>`);
  });
  if (emptyWallets === wallets.length) lines.push('Belum ada fee yang siap di-claim.');
  else if (emptyWallets) lines.push('', `<i>${emptyWallets} wallet lain belum ada fee.</i>`);
  if (claimKnown && claimTotal > 0) lines.push('', `💰 Total siap claim: <b>${fmtUsd(claimTotal)}</b>`);

  const pending = [];
  launches.forEach((l, i) => {
    const total = (curveBals[i * 2] || 0n) + (curveBals[i * 2 + 1] || 0n);
    if (total > 0n) pending.push({ ...l, total });
  });
  if (pending.length) {
    lines.push('', '<b>Fee nyangkut di curve</b> (perlu di-sweep dulu ke escrow):');
    for (const p of pending) {
      const pr = p.pair || ETH_PAIR;
      const v = px.usdOf(pr.address === zeroAddress ? null : pr.address, p.total, pr.decimals);
      lines.push(`$${esc(p.symbol)}: ${fmtUnits(p.total, pr.decimals)} ${esc(pr.symbol)}${usdTag(v)} (total, belum dipotong bagian protokol)`);
      kb.text(`🧹 Sweep $${p.symbol}${btnUsd(v)}`.slice(0, 60), `c:sweep:${p.curve}`).row();
    }
  }

  lines.push('', '<i>Fee token yang udah graduate di-sweep otomatis sama operator Pons, tinggal claim.</i>');
  kb.text('🔄 Refresh', 'c:refresh');
  return { text: lines.join('\n'), kb };
}

// Never leave a screen stuck on "⏳": give up after 30s with a retry button.
function withTimeout(promise, ms = 30_000) {
  return Promise.race([
    promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error('RPC kelamaan (>30 detik). Coba lagi bentar.')), ms)),
  ]);
}

async function showClaim(ctx, edit = false) {
  let v;
  try {
    v = await withTimeout(claimView());
  } catch (e) {
    v = { text: `❌ Gagal ngecek fee: ${esc(e.shortMessage || e.message)}`, kb: new InlineKeyboard().text('🔄 Coba lagi', 'c:refresh') };
  }
  const opts = { parse_mode: 'HTML', reply_markup: v.kb };
  if (edit) return ctx.editMessageText(v.text, opts).catch(() => {});
  return ctx.reply(v.text, opts);
}

async function sendTx(w, params) {
  const { request } = await pub.simulateContract({ account: w.account, ...params });
  const wallet = createWalletClient({ account: w.account, chain: robinhood, transport: http(RPC_URL) });
  const hash = await wallet.writeContract(request);
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error('Transaksi gagal');
  return hash;
}

async function claimCmd(ctx) {
  const msg = await ctx.reply('⏳ Ngecek fee...');
  const t0 = Date.now();
  try {
    const v = await withTimeout(claimView());
    await ctx.api.editMessageText(ctx.chat.id, msg.message_id, v.text, { parse_mode: 'HTML', reply_markup: v.kb });
  } catch (e) {
    console.error('claim error:', e);
    await ctx.api
      .editMessageText(ctx.chat.id, msg.message_id, `❌ Gagal ngecek fee: ${esc(e.shortMessage || e.message)}`, {
        parse_mode: 'HTML',
        reply_markup: new InlineKeyboard().text('🔄 Coba lagi', 'c:refresh'),
      })
      .catch(() => {});
  }
  console.log(`/claim ${Date.now() - t0}ms`);
}

bot.command('claim', (ctx) => claimCmd(ctx));

bot.callbackQuery('c:refresh', async (ctx) => {
  await ctx.answerCallbackQuery('Refresh...');
  await showClaim(ctx, true);
});

bot.callbackQuery(/^c:ct:(\d+)$/, async (ctx) => {
  const t = claimTargets.get(ctx.match[1]);
  if (!t) return ctx.answerCallbackQuery('Data kedaluwarsa, tap Refresh.');
  const w = store.get(t.wallet);
  if (!w) return ctx.answerCallbackQuery('Wallet nggak ada.');
  await ctx.answerCallbackQuery('Claiming...');
  try {
    const hash = t.token
      ? await sendTx(w, { address: PONS.feeEscrow, abi: escrowTokenAbi, functionName: 'claimToken', args: [t.token] })
      : await sendTx(w, { address: PONS.feeEscrow, abi: escrowAbi, functionName: 'claim' });
    await ctx.reply(`✅ Fee ${esc(t.symbol)} masuk ke <b>${esc(w.name)}</b>. ${txLink(hash)}`, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });
  } catch (e) {
    await ctx.reply(`❌ Claim gagal: ${esc(explainError(e))}`, { parse_mode: 'HTML' });
  }
  await showClaim(ctx, true);
});

bot.callbackQuery(/^c:sweep:(0x[0-9a-fA-F]{40})$/, async (ctx) => {
  const curve = getAddress(ctx.match[1]);
  const l = loadLaunches().find((x) => x.curve.toLowerCase() === curve.toLowerCase());
  const w = (l && store.get(l.wallet)) || store.getActive();
  if (!w) return ctx.answerCallbackQuery('Wallet nggak ada.');
  await ctx.answerCallbackQuery('Sweeping...');
  try {
    const hash = await sendTx(w, { address: curve, abi: curveAbi, functionName: 'sweepFees', args: [0n] });
    await ctx.reply(`🧹 Sweep $${esc(l?.symbol || '')} beres, fee udah masuk escrow. Tinggal tap Claim. ${txLink(hash)}`, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });
  } catch (e) {
    await ctx.reply(
      `❌ Sweep gagal: ${esc(explainError(e))}\nKalau token ini pakai buyback, sweep-nya cuma bisa lewat operator Pons (otomatis, ada jeda waktu).`,
      { parse_mode: 'HTML' },
    );
  }
  await showClaim(ctx, true);
});

// ---------- track tokens launched before the bot recorded them ----------
const pendingTrack = new Set();

function findAddressByKey(obj, re, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 5) return null;
  for (const [k, v] of Object.entries(obj)) {
    if (re.test(k) && typeof v === 'string' && isAddress(v)) return getAddress(v);
  }
  for (const v of Object.values(obj)) {
    const hit = findAddressByKey(v, re, depth + 1);
    if (hit) return hit;
  }
  return null;
}

async function findLaunch(token) {
  // 1) Pons public API
  try {
    const res = await fetch(`https://www.ponsfamily.com/api/pons-token/${token}`);
    if (res.ok) {
      const j = await res.json();
      const curve = findAddressByKey(j, /curve/i);
      if (curve) return { curve, pair: findAddressByKey(j, /^(pair|quote)/i), deployer: findAddressByKey(j, /(creator|deployer)/i) };
    }
  } catch {
    /* fall through */
  }
  // 2) TokenLaunched event, scanning back from the latest block
  const latest = await pub.getBlockNumber();
  const step = 250_000n;
  for (let i = 0n; i < 40n; i++) {
    const toBlock = latest - i * step;
    if (toBlock <= 0n) break;
    const fromBlock = toBlock > step ? toBlock - step + 1n : 0n;
    try {
      const logs = await pub.getContractEvents({
        address: PONS.factory,
        abi: factoryAbi,
        eventName: 'TokenLaunched',
        args: { token },
        fromBlock,
        toBlock,
      });
      if (logs.length) {
        const a = logs[0].args;
        return { curve: a.curve, pair: a.pairToken, deployer: a.deployer };
      }
    } catch {
      /* RPC range limit — keep going */
    }
  }
  return null;
}

async function trackToken(ctx, tokenInput, curveInput) {
  if (!isAddress(tokenInput || '')) return ctx.reply('⚠️ CA token nggak valid.');
  const token = getAddress(tokenInput);
  if (loadLaunches().some((l) => l.token.toLowerCase() === token.toLowerCase())) {
    return ctx.reply('Token ini udah ke-track. Cek /claim.');
  }
  const status = await ctx.reply('🔎 Nyari curve token ini...');
  let info = curveInput && isAddress(curveInput) ? { curve: getAddress(curveInput) } : await findLaunch(token);
  if (!info?.curve) {
    return ctx.api.editMessageText(
      ctx.chat.id,
      status.message_id,
      'Curve-nya nggak ketemu otomatis. Kirim ulang pakai format:\n/track CA_TOKEN CA_CURVE\n(CA curve ada di pesan sukses launch atau di explorer).',
    );
  }
  let pair = ETH_PAIR;
  if (info.pair && info.pair !== zeroAddress) pair = await resolvePair(info.pair).catch(() => ETH_PAIR);
  const symbol = await pub.readContract({ address: token, abi: erc20Abi, functionName: 'symbol' }).catch(() => short(token));
  const wallet = info.deployer && store.get(info.deployer) ? info.deployer : store.getActive()?.address;
  saveLaunch({ token, curve: info.curve, symbol, wallet, pair, tracked: true, at: Date.now() });
  return ctx.api.editMessageText(
    ctx.chat.id,
    status.message_id,
    `📌 $${esc(symbol)} ke-track.\nCurve: <code>${info.curve}</code>\nPair: ${esc(pair.symbol)}\n\nSekarang tombol 🧹 Sweep-nya bakal muncul di /claim kalau ada fee nyangkut.`,
    { parse_mode: 'HTML' },
  );
}

bot.command('track', async (ctx) => {
  const [token, curve] = (ctx.match || '').trim().split(/\s+/);
  if (!token) {
    pendingTrack.add(ctx.chat.id);
    return ctx.reply('Paste CA token yang mau di-track (boleh tambah CA curve di belakangnya, pisah spasi).');
  }
  return trackToken(ctx, token, curve);
});

// ---------- menu buttons ----------
bot.callbackQuery(/^m:(\w+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  switch (ctx.match[1]) {
    case 'launch':
      return launchCmd(ctx);
    case 'wallets':
      return showWallets(ctx);
    case 'claim':
      return claimCmd(ctx);
    case 'holdings':
      return holdingsCmd(ctx);
    case 'new': {
      const w = store.generate();
      return ctx.reply(
        `✅ Wallet baru: <b>${esc(w.name)}</b>\n<code>${w.address}</code>\n\nIsi ETH (Robinhood Chain) ke address ini. Backup private key pakai tombol 🔑 di 👛 Wallet. Ganti nama: /renamewallet nama`,
        { parse_mode: 'HTML' },
      );
    }
    case 'import':
      pendingImport.set(ctx.chat.id, undefined);
      return ctx.reply('Kirim private key-nya sekarang. Pesannya bakal langsung gua hapus. Ketik /cancel buat batal.');
    case 'send':
      return sendCmd(ctx);
    case 'track':
      pendingTrack.add(ctx.chat.id);
      return ctx.reply('Paste CA token yang mau di-track (boleh tambah CA curve di belakangnya, pisah spasi).');
    default:
      return startCmd(ctx);
  }
});

// ---------- holdings: burn / sell ----------
const DEAD = '0x000000000000000000000000000000000000dEaD';
const holdTargets = new Map(); // id -> { wallet, token, curve, symbol, bal, pair }
let holdSeq = 0;

async function holdingsCmd(ctx) {
  const msg = await ctx.reply('⏳ Ngecek coin di wallet...');
  const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('RPC kelamaan (>25 detik). Coba lagi bentar.')), 25_000));
  try {
    await Promise.race([holdingsInner(ctx, msg), timeout]);
  } catch (e) {
    console.error('holdings error:', e);
    await ctx.api
      .editMessageText(ctx.chat.id, msg.message_id, `❌ Gagal ngecek coin: ${esc(e.shortMessage || e.message)}`, {
        parse_mode: 'HTML',
        reply_markup: new InlineKeyboard().text('🔄 Coba lagi', 'm:holdings'),
      })
      .catch(() => {});
  }
}

async function holdingsInner(ctx, msg) {
  holdTargets.clear();
  const kb = new InlineKeyboard();
  const lines = ['<b>💼 Coin saya</b>', ''];
  const seen = new Set();
  const launches = loadLaunches().filter((l) => (seen.has(l.token) ? false : seen.add(l.token)));
  const combos = store.list().flatMap((w) => launches.map((l) => ({ w, l })));
  const bals = await Promise.all(
    combos.map(({ w, l }) => pub.readContract({ address: l.token, abi: erc20Abi, functionName: 'balanceOf', args: [w.address] }).catch(() => 0n)),
  );
  const held = combos.map((c, i) => ({ ...c, bal: bals[i] })).filter((c) => c.bal > 0n);
  const [grads, px] = await Promise.all([
    Promise.all(held.map(({ l }) => pub.readContract({ address: l.curve, abi: curveTradeAbi, functionName: 'readyToGraduate' }).catch(() => false))),
    prices.snapshot(held.map(({ l }) => l.token)),
  ]);
  let holdTotal = 0;
  let holdKnown = false;
  for (let i = 0; i < held.length; i++) {
    {
      const { w, l, bal } = held[i];
      const grad = grads[i];
      const id = String(++holdSeq);
      holdTargets.set(id, { wallet: w.address, token: l.token, curve: l.curve, symbol: l.symbol, bal, pair: l.pair || ETH_PAIR });
      const v = px.usdOf(l.token, bal);
      if (v != null) {
        holdTotal += v;
        holdKnown = true;
      }
      lines.push(`$${esc(l.symbol)} · ${fmtUnits(bal)}${usdTag(v)} · <b>${esc(w.name)}</b>${grad ? ' · udah graduate' : ''}`);
      kb.text(`🔥 Burn $${l.symbol}`.slice(0, 40), `h:b:${id}`);
      if (!grad) kb.text('💰 Sell 50%', `h:s50:${id}`).text('💰 Sell 100%', `h:s100:${id}`);
      kb.row();
    }
  }
  if (lines.length === 2) lines.push('Belum ada coin. Coin yang kebaca cuma token yang di-launch / di-/track lewat bot.');
  else {
    if (holdKnown) lines.push('', `💰 Total: <b>${fmtUsd(holdTotal)}</b>`);
    lines.push('', '<i>Sell lewat curve Pons (sebelum graduate), slippage maks 5%. Harga USD dari DexScreener, token yang belum kebaca nggak ada angka $-nya.</i>');
  }
  kb.text('🔄 Refresh', 'm:holdings');
  await ctx.api.editMessageText(ctx.chat.id, msg.message_id, lines.join('\n'), { parse_mode: 'HTML', reply_markup: kb });
}
bot.command('holdings', (ctx) => holdingsCmd(ctx));

bot.callbackQuery(/^h:b:(\d+)$/, async (ctx) => {
  const t = holdTargets.get(ctx.match[1]);
  if (!t) return ctx.answerCallbackQuery('Data kedaluwarsa, tap Refresh.');
  await ctx.answerCallbackQuery();
  await ctx.reply(`🔥 Burn <b>${fmtUnits(t.bal)} $${esc(t.symbol)}</b>? Token dikirim ke address dead dan <b>nggak bisa balik</b>.`, {
    parse_mode: 'HTML',
    reply_markup: new InlineKeyboard().text('Ya, burn', `h:bok:${ctx.match[1]}`).text('Batal', 'w:delno'),
  });
});

async function runHold(ctx, id, fn, label) {
  const t = holdTargets.get(id);
  if (!t) return ctx.answerCallbackQuery('Data kedaluwarsa, tap Refresh.');
  const w = store.get(t.wallet);
  if (!w) return ctx.answerCallbackQuery('Wallet nggak ada.');
  await ctx.answerCallbackQuery(`${label}...`);
  try {
    const text = await fn(t, w);
    holdTargets.delete(id);
    await ctx.reply(text, { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
  } catch (e) {
    await ctx.reply(`❌ ${label} gagal: ${esc(explainError(e))}`, { parse_mode: 'HTML' });
  }
}

bot.callbackQuery(/^h:bok:(\d+)$/, (ctx) =>
  runHold(ctx, ctx.match[1], async (t, w) => {
    const hash = await sendTx(w, { address: t.token, abi: erc20Abi, functionName: 'transfer', args: [DEAD, t.bal] });
    await ctx.deleteMessage().catch(() => {});
    return `🔥 ${fmtUnits(t.bal)} $${esc(t.symbol)} udah di-burn. ${txLink(hash)}`;
  }, 'Burn'),
);

bot.callbackQuery(/^h:s(50|100):(\d+)$/, (ctx) =>
  runHold(ctx, ctx.match[2], async (t, w) => {
    const amt = ctx.match[1] === '50' ? t.bal / 2n : t.bal;
    const allowance = await pub.readContract({ address: t.token, abi: erc20Abi, functionName: 'allowance', args: [w.address, t.curve] });
    if (allowance < amt) await sendTx(w, { address: t.token, abi: erc20Abi, functionName: 'approve', args: [t.curve, amt] });
    const { result: out } = await pub.simulateContract({ account: w.account, address: t.curve, abi: curveTradeAbi, functionName: 'sell', args: [amt, 0n, w.address] });
    const minOut = (out * 95n) / 100n;
    const hash = await sendTx(w, { address: t.curve, abi: curveTradeAbi, functionName: 'sell', args: [amt, minOut, w.address] });
    const pairAddr = t.pair.address === zeroAddress ? null : t.pair.address;
    const px = await prices.snapshot(pairAddr ? [pairAddr] : []);
    return `💰 Kejual ${fmtUnits(amt)} $${esc(t.symbol)} ≈ ${fmtUnits(out, t.pair.decimals)} ${esc(t.pair.symbol)}${usdTag(px.usdOf(pairAddr, out, t.pair.decimals))}. ${txLink(hash)}`;
  }, 'Sell'),
);

// ---------- send ETH / token ----------
const sendSessions = new Map(); // chatId -> { step, wallet, asset, to, amount, max, busy }
const NATIVE = { address: null, symbol: 'ETH', decimals: 18 };

async function resolveSendAsset(input) {
  const t = input.trim().replace(/^\$/, '');
  if (t.toLowerCase() === 'eth') return NATIVE;
  const preset = PRESET_PAIRS.find((p) => p.symbol.toLowerCase() === t.toLowerCase());
  const address = preset ? getAddress(preset.address) : isAddress(t) ? getAddress(t) : null;
  if (!address) throw new Error('Tap tombol token, atau paste CA token-nya.');
  if (address === zeroAddress) return NATIVE;
  const decimals = await pub.readContract({ address, abi: erc20Abi, functionName: 'decimals' }).catch(() => null);
  if (decimals === null) throw new Error('Itu bukan token ERC-20 di Robinhood Chain (decimals nggak kebaca).');
  const symbol = await pub.readContract({ address, abi: erc20Abi, functionName: 'symbol' }).catch(() => preset?.symbol || short(address));
  return { address, symbol, decimals: Number(decimals) };
}

const assetBalance = (asset, owner) =>
  asset.address
    ? pub.readContract({ address: asset.address, abi: erc20Abi, functionName: 'balanceOf', args: [owner] })
    : pub.getBalance({ address: owner });

// Max ETH that can be sent after reserving gas (with a 30% buffer).
async function ethSendPlan(w, to, bal) {
  const fees = await pub.estimateFeesPerGas();
  const gas = await pub.estimateGas({ account: w.account, to, value: 0n });
  const gasLimit = (gas * 13n) / 10n;
  const cost = gasLimit * fees.maxFeePerGas;
  return { gasLimit, fees, cost, sendable: bal > cost ? bal - cost : 0n };
}

function sendSummary(s) {
  const w = store.get(s.wallet);
  const lines = [
    '<b>📤 Cek lagi sebelum kirim</b>',
    '',
    `Dari: <b>${esc(w?.name || '-')}</b> <code>${w ? short(w.address) : '-'}</code>`,
    `Ke: <code>${s.to}</code>`,
    `Jumlah: <b>${s.max ? 'SEMUA (max)' : fmtUnits(s.amount, s.asset.decimals)} ${esc(s.asset.symbol)}</b>${s.max || !s.px ? '' : usdTag(s.px.usdOf(s.asset.address, s.amount, s.asset.decimals))}`,
  ];
  if (s.asset.address) lines.push(`Token: <code>${s.asset.address}</code>`);
  lines.push('', '⚠️ Transfer on-chain <b>nggak bisa dibatalin</b>. Pastikan address tujuan bener dan ada di Robinhood Chain.');
  return lines.join('\n');
}

function sendConfirmKb() {
  const kb = new InlineKeyboard();
  if (store.list().length > 1) kb.text('👛 Ganti wallet', 'snd:wallet').row();
  return kb.text('📤 Kirim', 'snd:go').text('Batal', 'snd:cancel');
}

async function sendCmd(ctx) {
  const w = store.getActive();
  if (!w) return ctx.reply('Belum ada wallet. Bikin dulu pakai /newwallet atau /importwallet.');
  sessions.delete(ctx.chat.id);
  pendingTrack.delete(ctx.chat.id);
  pendingImport.delete(ctx.chat.id);
  sendSessions.set(ctx.chat.id, { step: 'asset', wallet: w.address });
  const kb = new InlineKeyboard().text('ETH', 'snd:a:ETH');
  PRESET_PAIRS.filter((p) => p.address !== zeroAddress).forEach((p) => kb.text(p.symbol, `snd:a:${p.symbol}`));
  return ctx.reply(
    `📤 <b>Kirim</b> dari <b>${esc(w.name)}</b> <code>${short(w.address)}</code>\n\nMau kirim apa? Tap tombol, atau paste CA token lain (misal token hasil launch).`,
    { parse_mode: 'HTML', reply_markup: kb },
  );
}

async function sendPickAsset(ctx, s, input) {
  s.asset = await resolveSendAsset(input);
  s.step = 'to';
  return ctx.reply(`Kirim <b>${esc(s.asset.symbol)}</b>. Paste <b>address tujuan</b>:`, { parse_mode: 'HTML' });
}

async function sendStep(ctx, s, text) {
  if (s.step === 'asset') return sendPickAsset(ctx, s, text);
  if (s.step === 'to') {
    if (!isAddress(text)) throw new Error('Address nggak valid. Harus 0x... 42 karakter.');
    const to = getAddress(text);
    if (to === zeroAddress) throw new Error('Nggak bisa kirim ke address 0x0.');
    if (to === s.wallet) throw new Error('Itu address wallet pengirim sendiri.');
    s.to = to;
    s.step = 'amount';
    const [bal, px] = await Promise.all([assetBalance(s.asset, s.wallet).catch(() => null), prices.snapshot(s.asset.address ? [s.asset.address] : [])]);
    s.px = px;
    const unit = px.priceOf(s.asset.address);
    return ctx.reply(
      `Saldo: <b>${bal === null ? '?' : fmtUnits(bal, s.asset.decimals)} ${esc(s.asset.symbol)}</b>${bal === null ? '' : usdTag(px.usdOf(s.asset.address, bal, s.asset.decimals))}${unit ? `\n<i>1 ${esc(s.asset.symbol)} ≈ ${fmtUsd(unit)}</i>` : ''}\n\nKirim <b>berapa</b>? Contoh: ${s.asset.address ? '1000' : '0.01'}, atau ketik <b>max</b> buat semua${s.asset.address ? '' : ' (dipotong gas)'}.`,
      { parse_mode: 'HTML' },
    );
  }
  if (s.step === 'amount') {
    const v = text.toLowerCase().replace(',', '.');
    if (['max', 'all', 'semua'].includes(v)) {
      s.max = true;
      s.amount = 0n;
    } else {
      if (!/^\d*\.?\d+$/.test(v)) throw new Error('Isi angka, contoh 0.01, atau ketik max.');
      const amount = parseUnits(v, s.asset.decimals);
      if (amount <= 0n) throw new Error('Jumlah harus lebih dari 0.');
      const bal = await assetBalance(s.asset, s.wallet);
      if (amount > bal) throw new Error(`Saldo kurang. Punya ${fmtUnits(bal, s.asset.decimals)} ${s.asset.symbol}.`);
      s.max = false;
      s.amount = amount;
    }
    s.step = 'confirm';
    return ctx.reply(sendSummary(s), { parse_mode: 'HTML', reply_markup: sendConfirmKb() });
  }
}

async function doSend(s) {
  const w = store.get(s.wallet);
  if (!w) throw new Error('Wallet pengirim nggak ditemukan.');
  const bal = await assetBalance(s.asset, w.address);
  if (s.asset.address) {
    const amount = s.max ? bal : s.amount;
    if (amount === 0n) throw new Error(`Saldo ${s.asset.symbol} kosong.`);
    if (amount > bal) throw new Error(`Saldo kurang. Punya ${fmtUnits(bal, s.asset.decimals)} ${s.asset.symbol}.`);
    const hash = await sendTx(w, { address: s.asset.address, abi: erc20Abi, functionName: 'transfer', args: [s.to, amount] });
    return { hash, amount };
  }
  const plan = await ethSendPlan(w, s.to, bal);
  const amount = s.max ? plan.sendable : s.amount;
  if (amount === 0n) throw new Error('Saldo ETH nggak cukup buat bayar gas.');
  if (amount + plan.cost > bal) throw new Error(`ETH nggak cukup buat jumlah + gas. Maks bisa kirim ~${fmtUnits(plan.sendable)} ETH (ketik max).`);
  const wallet = createWalletClient({ account: w.account, chain: robinhood, transport: http(RPC_URL) });
  const hash = await wallet.sendTransaction({
    to: s.to,
    value: amount,
    gas: plan.gasLimit,
    maxFeePerGas: plan.fees.maxFeePerGas,
    maxPriorityFeePerGas: plan.fees.maxPriorityFeePerGas,
  });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`Transaksi gagal: ${hash}`);
  return { hash, amount };
}

bot.command('send', (ctx) => sendCmd(ctx));

bot.callbackQuery(/^snd:a:(\w+)$/, async (ctx) => {
  const s = sendSessions.get(ctx.chat.id);
  if (!s || s.step !== 'asset') return ctx.answerCallbackQuery('Sesi udah habis, /send lagi.');
  await ctx.answerCallbackQuery();
  await ctx.editMessageReplyMarkup().catch(() => {});
  try {
    await sendPickAsset(ctx, s, ctx.match[1]);
  } catch (e) {
    await ctx.reply(`⚠️ ${esc(e.message)}`);
  }
});

bot.callbackQuery('snd:wallet', async (ctx) => {
  const s = sendSessions.get(ctx.chat.id);
  if (!s || s.step !== 'confirm') return ctx.answerCallbackQuery('Sesi udah habis, /send lagi.');
  if (s.busy) return ctx.answerCallbackQuery('Lagi proses...');
  let next = store.next(s.wallet);
  if (next === s.to) next = store.next(next);
  s.wallet = next || s.wallet;
  const w = store.get(s.wallet);
  const bal = await assetBalance(s.asset, w.address).catch(() => null);
  const v = bal === null || !s.px ? null : s.px.usdOf(s.asset.address, bal, s.asset.decimals);
  await ctx.answerCallbackQuery(`${w.name} · ${bal === null ? '?' : fmtUnits(bal, s.asset.decimals)} ${s.asset.symbol}${v == null ? '' : ` (~${fmtUsd(v)})`}`);
  await ctx.editMessageText(sendSummary(s), { parse_mode: 'HTML', reply_markup: sendConfirmKb() }).catch(() => {});
});

bot.callbackQuery('snd:cancel', async (ctx) => {
  sendSessions.delete(ctx.chat.id);
  await ctx.answerCallbackQuery();
  await ctx.editMessageReplyMarkup().catch(() => {});
  await ctx.reply('Kirim dibatalin.');
});

bot.callbackQuery('snd:go', async (ctx) => {
  const s = sendSessions.get(ctx.chat.id);
  if (!s || s.step !== 'confirm') return ctx.answerCallbackQuery('Sesi udah habis, /send lagi.');
  if (s.busy) return ctx.answerCallbackQuery('Lagi proses...');
  s.busy = true;
  await ctx.answerCallbackQuery('Ngirim...');
  await ctx.editMessageReplyMarkup().catch(() => {});
  const status = await ctx.reply('⏳ Kirim transaksi ke Robinhood Chain...');
  try {
    const r = await doSend(s);
    sendSessions.delete(ctx.chat.id);
    const w = store.get(s.wallet);
    await ctx.api.editMessageText(
      ctx.chat.id,
      status.message_id,
      `✅ Kekirim <b>${fmtUnits(r.amount, s.asset.decimals)} ${esc(s.asset.symbol)}</b>${s.px ? usdTag(s.px.usdOf(s.asset.address, r.amount, s.asset.decimals)) : ''} dari <b>${esc(w?.name || '')}</b> ke <code>${s.to}</code>\n${txLink(r.hash)}`,
      { parse_mode: 'HTML', link_preview_options: { is_disabled: true } },
    );
  } catch (e) {
    s.busy = false;
    console.error('send error:', e);
    await ctx.api.editMessageText(ctx.chat.id, status.message_id, `❌ Kirim gagal: ${esc(explainError(e))}`, {
      parse_mode: 'HTML',
      reply_markup: sendConfirmKb(),
    });
  }
});

bot.command('cancel', (ctx) => {
  sessions.delete(ctx.chat.id);
  sendSessions.delete(ctx.chat.id);
  pendingImport.delete(ctx.chat.id);
  pendingTrack.delete(ctx.chat.id);
  return ctx.reply('Dibatalin.');
});

bot.command('launch', (ctx) => launchCmd(ctx));

async function launchCmd(ctx) {
  const w = store.getActive();
  if (!w) return ctx.reply('Belum ada wallet. Bikin dulu pakai /newwallet atau /importwallet.');
  const can = await checkCanLaunch(w.address);
  if (can === false) {
    await ctx.reply(`⚠️ Wallet aktif (${w.name}) belum boleh launch di Pons (canLaunch = false). Lu masih bisa ganti wallet di langkah terakhir.`);
  }
  sendSessions.delete(ctx.chat.id);
  const s = { step: 0, data: { wallet: w.address, pair: ETH_PAIR, buyback: false, description: '', twitter: '', telegram: '', website: '', exempt: [] } };
  sessions.set(ctx.chat.id, s);
  await askStep(ctx, s);
}

bot.on(['message:text', 'message:photo'], async (ctx) => {
  if (pendingImport.has(ctx.chat.id) && ctx.message.text && !ctx.message.text.startsWith('/')) {
    const name = pendingImport.get(ctx.chat.id);
    pendingImport.delete(ctx.chat.id);
    await ctx.deleteMessage().catch(() => {});
    try {
      const w = store.add(ctx.message.text, name);
      return ctx.reply(`✅ Wallet di-import: <b>${esc(w.name)}</b>\n<code>${w.address}</code>`, { parse_mode: 'HTML' });
    } catch (e) {
      return ctx.reply(`⚠️ ${e.message}`);
    }
  }
  const snd = sendSessions.get(ctx.chat.id);
  if (snd && snd.step !== 'confirm' && ctx.message.text && !ctx.message.text.startsWith('/')) {
    try {
      return await sendStep(ctx, snd, ctx.message.text.trim());
    } catch (e) {
      return ctx.reply(`⚠️ ${esc(e.shortMessage || e.message)}`);
    }
  }
  if (pendingTrack.has(ctx.chat.id) && ctx.message.text && !ctx.message.text.startsWith('/')) {
    pendingTrack.delete(ctx.chat.id);
    const [token, curve] = ctx.message.text.trim().split(/\s+/);
    return trackToken(ctx, token, curve);
  }
  const s = sessions.get(ctx.chat.id);
  if (!s || s.step >= STEPS.length) return;
  const step = STEPS[s.step];

  try {
    if (ctx.message.photo) {
      if (!step.photo) return ctx.reply('Di langkah ini kirim teks ya.');
      if (!PINATA_JWT) return ctx.reply('Upload foto butuh PINATA_JWT. Kirim link gambar aja.');
      const file = await ctx.getFile();
      const url = `https://api.telegram.org/file/bot${BOT_TOKEN}/${file.file_path}`;
      await ctx.reply('Upload logo ke IPFS...');
      s.data[step.key] = await uploadToPinata(url, `logo-${Date.now()}.jpg`);
    } else {
      const text = ctx.message.text.trim();
      if (text.startsWith('/')) return;
      if (step.optional && SKIP.has(text.toLowerCase())) {
        // keep default
      } else {
        if (step.key === 'pair') await ctx.reply('⏳ Ngecek pair di Pons...');
        s.data[step.key] = await step.parse(text, s.data);
      }
    }
  } catch (e) {
    return ctx.reply(`⚠️ ${e.message}`);
  }
  return advance(ctx, s);
});

bot.callbackQuery(/^pair:(\w+)$/, async (ctx) => {
  const s = sessions.get(ctx.chat.id);
  if (!s || STEPS[s.step]?.key !== 'pair') return ctx.answerCallbackQuery('Bukan di langkah pair.');
  await ctx.answerCallbackQuery('Ngecek pair...');
  try {
    s.data.pair = await resolvePair(ctx.match[1]);
  } catch (e) {
    return ctx.reply(`⚠️ ${e.message}`);
  }
  await ctx.editMessageReplyMarkup().catch(() => {});
  await ctx.reply(`Pair: <b>${esc(s.data.pair.symbol)}</b> ✅`, { parse_mode: 'HTML' });
  return advance(ctx, s);
});

bot.callbackQuery('launch:buyback', async (ctx) => {
  const s = sessions.get(ctx.chat.id);
  if (!s) return ctx.answerCallbackQuery('Sesi udah habis, /launch lagi.');
  s.data.buyback = !s.data.buyback;
  await ctx.answerCallbackQuery();
  await ctx.editMessageText(summary(s.data), {
    parse_mode: 'HTML',
    reply_markup: confirmKeyboard(s.data),
    link_preview_options: { is_disabled: true },
  });
});

bot.callbackQuery('launch:wallet', async (ctx) => {
  const s = sessions.get(ctx.chat.id);
  if (!s) return ctx.answerCallbackQuery('Sesi udah habis, /launch lagi.');
  if (s.busy) return ctx.answerCallbackQuery('Lagi proses...');
  s.data.wallet = store.next(s.data.wallet) || s.data.wallet;
  const w = store.get(s.data.wallet);
  const can = await checkCanLaunch(w.address);
  await ctx.answerCallbackQuery(`${w.name}${can === false ? ' · belum di-whitelist Pons' : ''}`);
  await ctx.editMessageText(summary(s.data), {
    parse_mode: 'HTML',
    reply_markup: confirmKeyboard(s.data),
    link_preview_options: { is_disabled: true },
  });
});

bot.callbackQuery('launch:cancel', async (ctx) => {
  sessions.delete(ctx.chat.id);
  await ctx.answerCallbackQuery();
  await ctx.editMessageReplyMarkup();
  await ctx.reply('Dibatalin.');
});

bot.callbackQuery('launch:go', async (ctx) => {
  const s = sessions.get(ctx.chat.id);
  if (!s) return ctx.answerCallbackQuery('Sesi udah habis, /launch lagi.');
  if (s.busy) return ctx.answerCallbackQuery('Lagi proses...');
  s.busy = true;
  await ctx.answerCallbackQuery('Launching...');
  await ctx.editMessageReplyMarkup();
  const status = await ctx.reply('⏳ Kirim transaksi ke Robinhood Chain...');

  try {
    const r = await doLaunch(s.data);
    sessions.delete(ctx.chat.id);
    if (r.token && r.curve) {
      try {
        saveLaunch({ token: r.token, curve: r.curve, symbol: s.data.symbol, wallet: s.data.wallet, pair: s.data.pair, tx: r.hash, at: Date.now() });
      } catch (e) {
        console.warn('Gagal simpan launch:', e.message);
      }
    }
    const lines = [
      `✅ <b>$${esc(s.data.symbol)} live di Pons V2!</b>`,
      '',
      r.token ? `CA: <code>${r.token}</code>` : 'CA: cek di tx (event nggak kebaca)',
      r.curve ? `Curve: ${addrLink(r.curve)}` : '',
      `Fee launch: ${formatEther(r.fee)} ETH${usdTag((await prices.snapshot()).usdOf(null, r.fee))}`,
      txLink(r.hash),
      r.token ? `<a href="${EXPLORER_URL}/token/${r.token}">Lihat token di explorer</a>` : '',
    ].filter(Boolean);
    await ctx.api.editMessageText(ctx.chat.id, status.message_id, lines.join('\n'), {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });
  } catch (e) {
    s.busy = false;
    console.error(e);
    await ctx.api.editMessageText(ctx.chat.id, status.message_id, `❌ Gagal: ${esc(explainError(e))}`, {
      parse_mode: 'HTML',
      reply_markup: confirmKeyboard(s.data),
    });
  }
});

bot.catch((err) => console.error('Bot error:', err.error));

// ---------- startup ----------
async function selfCheck() {
  const chainId = await pub.getChainId();
  if (chainId !== 4663) console.warn(`⚠️ RPC chain id ${chainId}, harusnya 4663`);
  const code = (await pub.getCode({ address: PONS.factory })) || '0x';
  for (const [name, item] of [['launchToken', launchTokenWithExemptions]]) {
    const sel = toFunctionSelector(item).slice(2);
    if (!code.includes(sel)) console.warn(`ℹ️ Selector ${name} (${sel}) nggak ketemu di bytecode factory (mungkin proxy) — simulasi tetap jadi pengaman.`);
  }
  const routerCode = (await pub.getCode({ address: PONS.router })) || '0x';
  const sel = toFunctionSelector(launchAndBuy).slice(2);
  if (!routerCode.includes(sel)) console.warn(`ℹ️ Selector launchAndBuy (${sel}) nggak ketemu di bytecode router.`);
  for (const w of store.list()) {
    console.log(`Wallet ${w.name} ${w.address} · canLaunch: ${await checkCanLaunch(w.address)}`);
  }
}

process.on('unhandledRejection', (e) => console.error('Unhandled rejection:', e));
process.on('uncaughtException', (e) => console.error('Uncaught exception:', e));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function setCommandMenu() {
  await bot.api
    .setMyCommands([
      { command: 'menu', description: 'Buka menu utama' },
      { command: 'launch', description: 'Launch token baru' },
      { command: 'wallets', description: 'Daftar wallet & pilih wallet aktif' },
      { command: 'claim', description: 'Cek & claim creator fee' },
      { command: 'holdings', description: 'Coin yang dipegang: burn / sell' },
      { command: 'send', description: 'Kirim ETH / token ke address lain' },
      { command: 'track', description: 'Daftarin token lama buat sweep' },
      { command: 'newwallet', description: 'Bikin wallet baru' },
      { command: 'importwallet', description: 'Import private key' },
      { command: 'renamewallet', description: 'Ganti nama wallet aktif' },
      { command: 'cancel', description: 'Batalin proses' },
    ])
    .catch((e) => console.warn('setMyCommands gagal:', e.message));
  await bot.api.setChatMenuButton({ menu_button: { type: 'commands' } }).catch(() => {});
}

// ---------- incoming transfer notifications ----------
const lastBal = new Map(); // `${wallet}:${asset}` -> bigint
async function checkIncoming() {
  const assets = [{ address: null, symbol: 'ETH', decimals: 18 }, ...PRESET_PAIRS.filter((p) => p.address !== zeroAddress).map((p) => ({ address: getAddress(p.address), symbol: p.symbol, decimals: null }))];
  for (const a of assets) {
    if (a.decimals == null) a.decimals = Number(await pub.readContract({ address: a.address, abi: erc20Abi, functionName: 'decimals' }).catch(() => 18));
  }
  for (const w of store.list()) {
    for (const a of assets) {
      const bal = a.address
        ? await pub.readContract({ address: a.address, abi: erc20Abi, functionName: 'balanceOf', args: [w.address] }).catch(() => null)
        : await pub.getBalance({ address: w.address }).catch(() => null);
      if (bal === null) continue;
      const key = `${w.address}:${a.symbol}`;
      const prev = lastBal.get(key);
      lastBal.set(key, bal);
      if (prev !== undefined && bal > prev) {
        const px = await prices.snapshot(a.address ? [a.address] : []);
        const text = `📥 <b>Transfer masuk</b>\n+${fmtUnits(bal - prev, a.decimals)} ${a.symbol}${usdTag(px.usdOf(a.address, bal - prev, a.decimals))} ke <b>${esc(w.name)}</b> <code>${short(w.address)}</code>\nSaldo: ${fmtUnits(bal, a.decimals)} ${a.symbol}${usdTag(px.usdOf(a.address, bal, a.decimals))}`;
        for (const id of allowed) await bot.api.sendMessage(id, text, { parse_mode: 'HTML' }).catch(() => {});
      }
    }
  }
}
let watcherOn = false;
function startWatcher() {
  if (watcherOn) return;
  watcherOn = true;
  let running = false;
  setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await checkIncoming();
    } catch (e) {
      console.warn('Watcher error:', e.message);
    }
    running = false;
  }, 20_000);
}

async function startBot() {
  await setCommandMenu();
  prices.startRefresher(() => [
    ...presetTokens,
    ...loadLaunches().flatMap((l) => [l.token, l.pair && l.pair.address !== zeroAddress ? l.pair.address : null]),
  ]);
  startWatcher();
  for (let attempt = 1; ; attempt++) {
    try {
      await bot.start({
        drop_pending_updates: attempt === 1,
        onStart: (me) => console.log(`Bot @${me.username} jalan.`),
      });
      return;
    } catch (e) {
      const code = e?.error_code ?? e?.error?.error_code;
      if (code === 401) {
        console.error('❌ BOT_TOKEN salah / udah di-revoke. Ganti di Variables.');
        await sleep(60_000);
      } else if (code === 409) {
        console.warn('⚠️ Ada instance bot lain yang lagi jalan (409). Coba lagi 5 detik...');
        await sleep(5_000);
      } else {
        console.error('Bot berhenti:', e?.description || e?.message || e);
        await sleep(5_000);
      }
    }
  }
}

process.once('SIGTERM', () => bot.stop());
process.once('SIGINT', () => bot.stop());

selfCheck()
  .catch((e) => console.warn('Self-check gagal:', e.shortMessage || e.message))
  .finally(startBot);

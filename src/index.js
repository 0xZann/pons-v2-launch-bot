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
  BaseError,
  ContractFunctionRevertedError,
} from 'viem';
import { PONS, factoryAbi, routerAbi, launchTokenWithExemptions, launchAndBuy, escrowAbi, curveAbi } from './abi.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createWalletStore } from './wallets.js';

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

const pub = createPublicClient({ chain: robinhood, transport: http(RPC_URL) });
const store = createWalletStore({
  dataDir: DATA_DIR,
  secret: WALLET_SECRET || BOT_TOKEN,
  envKeys: [PRIVATE_KEY, ...PRIVATE_KEYS.split(',')].map((k) => k.trim()).filter(Boolean),
});
const fixedFeeRecipient = FEE_RECIPIENT && isAddress(FEE_RECIPIENT) ? getAddress(FEE_RECIPIENT) : null;
const feeRecipientFor = (address) => fixedFeeRecipient || address;
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;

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

// ---------- launch wizard ----------
const SKIP = new Set(['skip', '-', 'no', 'none']);

const STEPS = [
  {
    key: 'name',
    ask: '1/10 · <b>Nama token</b>? (maks 64 byte)',
    parse: (t) => {
      if (!t || bytes(t) > 64) throw new Error('Nama wajib diisi, maks 64 byte.');
      return t;
    },
  },
  {
    key: 'symbol',
    ask: '2/10 · <b>Ticker</b>? (tanpa $, maks 16 byte)',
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
        ? '3/10 · Kirim <b>foto logo</b> (atau link gambar https://...).'
        : '3/10 · Kirim <b>link gambar logo</b> (https://..., maks 512 byte).',
    photo: true,
    parse: (t) => {
      if (!/^(https?:\/\/|ipfs:\/\/)/i.test(t) || bytes(t) > 512) throw new Error('Kirim link gambar yang valid (https:// atau ipfs://).');
      return t;
    },
  },
  {
    key: 'description',
    ask: '4/10 · <b>Deskripsi</b>? (ketik skip kalau kosong)',
    optional: true,
    parse: (t) => {
      if (bytes(t) > 2048) throw new Error('Deskripsi maks 2048 byte.');
      return t;
    },
  },
  { key: 'twitter', ask: '5/10 · Link <b>X/Twitter</b>? (skip kalau nggak ada)', optional: true, parse: social },
  { key: 'telegram', ask: '6/10 · Link <b>Telegram</b>? (skip kalau nggak ada)', optional: true, parse: social },
  { key: 'website', ask: '7/10 · Link <b>Website</b>? (skip kalau nggak ada)', optional: true, parse: social },
  {
    key: 'tax',
    ask: '8/10 · <b>Creator tax</b> per trade dalam persen (0–10). Contoh: 0, 1, 2.5',
    parse: (t) => {
      const n = Number(t.replace('%', '').replace(',', '.'));
      if (!Number.isFinite(n) || n < 0 || n > 10) throw new Error('Isi angka 0 sampai 10.');
      return Math.round(n * 100); // bps
    },
  },
  {
    key: 'buyWei',
    ask: '9/10 · <b>Dev buy</b> berapa ETH? (0 kalau nggak beli). Contoh: 0.05',
    parse: (t) => {
      const v = t.replace(',', '.');
      if (!/^\d*\.?\d+$/.test(v)) throw new Error('Isi angka ETH, contoh 0.05');
      return parseEther(v);
    },
  },
  {
    key: 'exempt',
    ask: '10/10 · Wallet yang <b>bebas snipe tax</b> (bundle), pisahkan pakai spasi/koma, maks 31. Ketik skip kalau nggak ada.',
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
  const text = typeof step.ask === 'function' ? step.ask() : step.ask;
  return ctx.reply(text, { parse_mode: 'HTML' });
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
    `Dev buy: ${formatEther(d.buyWei)} ETH`,
    `Bebas snipe tax: ${d.exempt.length} wallet`,
    `Wallet launch: <b>${esc(w?.name || '-')}</b> <code>${w ? short(w.address) : '-'}</code>`,
    `Fee ke: <code>${w ? feeRecipientFor(w.address) : '-'}</code>`,
    '',
    'Pair: ETH · Launch fee dibaca langsung dari kontrak.',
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
    args: [configId, zeroAddress],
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

  let request;
  if (d.buyWei > 0n) {
    // Launch + dev buy in one tx. The recipient is exempt from snipe tax automatically.
    ({ request } = await pub.simulateContract({
      account,
      address: PONS.router,
      abi: routerAbi,
      functionName: 'launchAndBuy',
      args: [params, configId, zeroAddress, d.buyWei, 0n, account.address, d.exempt],
      value: fee + d.buyWei,
    }));
  } else {
    ({ request } = await pub.simulateContract({
      account,
      address: PONS.factory,
      abi: factoryAbi,
      functionName: 'launchToken',
      args: [params, configId, zeroAddress, d.exempt],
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

bot.command('start', (ctx) =>
  ctx.reply(
    [
      '<b>Pons V2 Launcher</b> · Robinhood Chain',
      '',
      '/launch — launch token baru',
      '/wallets — daftar wallet, pilih wallet aktif',
      '/claim — cek & claim creator fee',
      '/newwallet nama — bikin wallet baru',
      '/importwallet nama — import private key',
      '/cancel — batalin proses launch',
    ].join('\n'),
    { parse_mode: 'HTML' },
  ),
);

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
  const rows = await Promise.all(
    list.map(async (w) => {
      const [bal, can] = await Promise.all([
        pub.getBalance({ address: w.address }).catch(() => null),
        checkCanLaunch(w.address),
      ]);
      const gate = can === null ? '?' : can ? '✅' : '❌';
      const mark = active?.address === w.address ? '👉 ' : '';
      return `${mark}<b>${esc(w.name)}</b>${w.source === 'env' ? ' (env)' : ''}\n<code>${w.address}</code>\n${bal === null ? '?' : formatEther(bal)} ETH · izin Pons ${gate}`;
    }),
  );
  const kb = new InlineKeyboard();
  for (const w of list) {
    const isActive = active?.address === w.address;
    kb.text(`${isActive ? '✅' : 'Pakai'} ${w.name}`.slice(0, 40), `w:use:${w.address}`);
    kb.text('🔑', `w:key:${w.address}`);
    if (w.source === 'chat') kb.text('🗑', `w:del:${w.address}`);
    kb.row();
  }
  return {
    text: `<b>Wallet</b> (👉 = aktif)\n\n${rows.join('\n\n')}\n\n/newwallet · /importwallet · /renamewallet`,
    kb,
  };
}

async function showWallets(ctx, edit = false) {
  const v = await walletsView();
  const opts = { parse_mode: 'HTML', reply_markup: v.kb };
  if (edit) return ctx.editMessageText(v.text, opts).catch(() => {});
  return ctx.reply(v.text, opts);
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
    `🔑 <b>${esc(w.name)}</b>\n<tg-spoiler>${w.pk}</tg-spoiler>\n\nSimpan di tempat aman. Pesan ini kehapus otomatis dalam 60 detik.`,
    { parse_mode: 'HTML' },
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
const fmt = (wei) => {
  const n = Number(formatEther(wei));
  return n === 0 ? '0' : n < 0.000001 ? '<0.000001' : n.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
};

async function claimView() {
  const wallets = store.list();
  if (!wallets.length) return { text: 'Belum ada wallet.', kb: undefined };
  const kb = new InlineKeyboard();
  const lines = ['<b>Creator fee</b>', ''];

  if (fixedFeeRecipient && !store.get(fixedFeeRecipient)) {
    lines.push(`⚠️ FEE_RECIPIENT diset ke <code>${short(fixedFeeRecipient)}</code> (bukan wallet bot), jadi fee token baru harus di-claim dari wallet itu.`, '');
  }

  for (const w of wallets) {
    const bal = await pub
      .readContract({ address: PONS.feeEscrow, abi: escrowAbi, functionName: 'balanceOf', args: [w.address] })
      .catch(() => null);
    lines.push(`👛 <b>${esc(w.name)}</b> <code>${short(w.address)}</code>\nSiap claim: <b>${bal === null ? '?' : fmt(bal)} ETH</b>`);
    if (bal && bal > 0n) kb.text(`💸 Claim ${fmt(bal)} ETH · ${w.name}`.slice(0, 60), `c:claim:${w.address}`).row();
  }

  const launches = loadLaunches().slice(-15);
  const pending = [];
  for (const l of launches) {
    const [q, t] = await Promise.all([
      pub.readContract({ address: l.curve, abi: curveAbi, functionName: 'quoteFeeBalance' }).catch(() => 0n),
      pub.readContract({ address: l.curve, abi: curveAbi, functionName: 'creatorTaxBalance' }).catch(() => 0n),
    ]);
    if (q + t > 0n) pending.push({ ...l, total: q + t });
  }
  if (pending.length) {
    lines.push('', '<b>Fee nyangkut di curve</b> (perlu di-sweep dulu ke escrow):');
    for (const p of pending) {
      lines.push(`$${esc(p.symbol)}: ${fmt(p.total)} ETH (total, belum dipotong bagian protokol)`);
      kb.text(`🧹 Sweep $${p.symbol}`.slice(0, 60), `c:sweep:${p.curve}`).row();
    }
  }

  lines.push('', '<i>Fee token yang udah graduate di-sweep otomatis sama operator Pons, tinggal claim.</i>');
  kb.text('🔄 Refresh', 'c:refresh');
  return { text: lines.join('\n'), kb };
}

async function showClaim(ctx, edit = false) {
  const v = await claimView();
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

bot.command('claim', async (ctx) => {
  const msg = await ctx.reply('⏳ Ngecek fee...');
  const v = await claimView();
  await ctx.api.editMessageText(ctx.chat.id, msg.message_id, v.text, { parse_mode: 'HTML', reply_markup: v.kb });
});

bot.callbackQuery('c:refresh', async (ctx) => {
  await ctx.answerCallbackQuery('Refresh...');
  await showClaim(ctx, true);
});

bot.callbackQuery(/^c:claim:(0x[0-9a-fA-F]{40})$/, async (ctx) => {
  const w = store.get(ctx.match[1]);
  if (!w) return ctx.answerCallbackQuery('Wallet nggak ada.');
  await ctx.answerCallbackQuery('Claiming...');
  try {
    const hash = await sendTx(w, { address: PONS.feeEscrow, abi: escrowAbi, functionName: 'claim' });
    await ctx.reply(`✅ Fee masuk ke <b>${esc(w.name)}</b>. ${txLink(hash)}`, { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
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

bot.command('cancel', (ctx) => {
  sessions.delete(ctx.chat.id);
  pendingImport.delete(ctx.chat.id);
  return ctx.reply('Dibatalin.');
});

bot.command('launch', async (ctx) => {
  const w = store.getActive();
  if (!w) return ctx.reply('Belum ada wallet. Bikin dulu pakai /newwallet atau /importwallet.');
  const can = await checkCanLaunch(w.address);
  if (can === false) {
    await ctx.reply(`⚠️ Wallet aktif (${w.name}) belum boleh launch di Pons (canLaunch = false). Lu masih bisa ganti wallet di langkah terakhir.`);
  }
  const s = { step: 0, data: { wallet: w.address, buyback: false, description: '', twitter: '', telegram: '', website: '', exempt: [] } };
  sessions.set(ctx.chat.id, s);
  await askStep(ctx, s);
});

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
        s.data[step.key] = step.parse(text);
      }
    }
  } catch (e) {
    return ctx.reply(`⚠️ ${e.message}`);
  }

  s.step += 1;
  if (s.step < STEPS.length) return askStep(ctx, s);
  return ctx.reply(summary(s.data), {
    parse_mode: 'HTML',
    reply_markup: confirmKeyboard(s.data),
    link_preview_options: { is_disabled: true },
  });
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
        saveLaunch({ token: r.token, curve: r.curve, symbol: s.data.symbol, wallet: s.data.wallet, tx: r.hash, at: Date.now() });
      } catch (e) {
        console.warn('Gagal simpan launch:', e.message);
      }
    }
    const lines = [
      `✅ <b>$${esc(s.data.symbol)} live di Pons V2!</b>`,
      '',
      r.token ? `CA: <code>${r.token}</code>` : 'CA: cek di tx (event nggak kebaca)',
      r.curve ? `Curve: ${addrLink(r.curve)}` : '',
      `Fee launch: ${formatEther(r.fee)} ETH`,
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

async function startBot() {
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

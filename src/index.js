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
import { privateKeyToAccount } from 'viem/accounts';
import { PONS, factoryAbi, routerAbi, launchTokenWithExemptions, launchAndBuy } from './abi.js';

// ---------- config ----------
const {
  BOT_TOKEN,
  PRIVATE_KEY,
  ALLOWED_USER_IDS = '',
  FEE_RECIPIENT = '',
  PINATA_JWT = '',
  RPC_URL = 'https://rpc.mainnet.chain.robinhood.com',
  EXPLORER_URL = 'https://robinhoodchain.blockscout.com',
} = process.env;

if (!BOT_TOKEN) throw new Error('BOT_TOKEN belum diisi di .env');
if (!PRIVATE_KEY) throw new Error('PRIVATE_KEY belum diisi di .env (bikin pakai: npm run wallet)');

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

const account = privateKeyToAccount(PRIVATE_KEY.startsWith('0x') ? PRIVATE_KEY : `0x${PRIVATE_KEY}`);
const pub = createPublicClient({ chain: robinhood, transport: http(RPC_URL) });
const wallet = createWalletClient({ account, chain: robinhood, transport: http(RPC_URL) });
const feeRecipient = FEE_RECIPIENT && isAddress(FEE_RECIPIENT) ? getAddress(FEE_RECIPIENT) : account.address;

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

async function checkCanLaunch() {
  try {
    return await pub.readContract({ address: PONS.factory, abi: factoryAbi, functionName: 'canLaunch', args: [account.address] });
  } catch {
    return null; // function not readable — skip the check, simulation will catch it
  }
}

async function uploadToPinata(fileUrl, filename) {
  const img = await fetch(fileUrl);
  if (!img.ok) throw new Error('Gagal download foto dari Telegram');
  const blob = await img.blob();
  const form = new FormData();
  form.append('file', blob, filename);
  const res = await fetch('https://api.pinata.cloud/pinning/pinFileToIPFS', {
    method: 'POST',
    headers: { Authorization: `Bearer ${PINATA_JWT}` },
    body: form,
  });
  if (!res.ok) throw new Error(`Upload Pinata gagal (${res.status})`);
  const json = await res.json();
  return `https://gateway.pinata.cloud/ipfs/${json.IpfsHash}`;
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
    `Fee ke: <code>${feeRecipient}</code>`,
    '',
    'Pair: ETH · Launch fee dibaca langsung dari kontrak.',
  ].join('\n');
}

function confirmKeyboard(d) {
  return new InlineKeyboard()
    .text(d.buyback ? 'Buyback: ON' : 'Buyback: OFF', 'launch:buyback')
    .row()
    .text('🚀 Launch', 'launch:go')
    .text('Batal', 'launch:cancel');
}

async function doLaunch(d) {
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
    creatorFeeRecipient: feeRecipient,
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
      '/wallet — alamat & saldo wallet bot',
      '/cancel — batalin proses launch',
    ].join('\n'),
    { parse_mode: 'HTML' },
  ),
);

bot.command('wallet', async (ctx) => {
  const [bal, can] = await Promise.all([pub.getBalance({ address: account.address }), checkCanLaunch()]);
  const gate = can === null ? 'nggak bisa dicek' : can ? '✅ boleh launch' : '❌ belum di-whitelist';
  await ctx.reply(
    `Wallet: <code>${account.address}</code>\nSaldo: ${formatEther(bal)} ETH\nStatus Pons: ${gate}`,
    { parse_mode: 'HTML' },
  );
});

bot.command('cancel', (ctx) => {
  sessions.delete(ctx.chat.id);
  return ctx.reply('Dibatalin.');
});

bot.command('launch', async (ctx) => {
  const can = await checkCanLaunch();
  if (can === false) {
    return ctx.reply('Wallet bot belum boleh launch di Pons (canLaunch = false). Public launch kemungkinan lagi ditutup / butuh whitelist.');
  }
  const s = { step: 0, data: { buyback: false, description: '', twitter: '', telegram: '', website: '', exempt: [] } };
  sessions.set(ctx.chat.id, s);
  await askStep(ctx, s);
});

bot.on(['message:text', 'message:photo'], async (ctx) => {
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
  const can = await checkCanLaunch();
  console.log(`Wallet ${account.address} · canLaunch: ${can}`);
}

selfCheck()
  .catch((e) => console.warn('Self-check gagal:', e.shortMessage || e.message))
  .finally(() => {
    bot.start({ onStart: (me) => console.log(`Bot @${me.username} jalan.`) });
  });

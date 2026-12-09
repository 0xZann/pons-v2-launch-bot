import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

// Wallet store:
// - Wallets from env (PRIVATE_KEY / PRIVATE_KEYS) are always loaded, read-only.
// - Wallets added from Telegram are saved encrypted (AES-256-GCM) in DATA_DIR/wallets.json.
export function createWalletStore({ dataDir, secret, envKeys }) {
  const key = createHash('sha256').update(secret).digest();
  const file = join(dataDir, 'wallets.json');
  const wallets = new Map(); // address -> { name, pk, source }
  let active = null;
  let saved = { active: null, wallets: [] };

  const normPk = (pk) => {
    const k = pk.trim().startsWith('0x') ? pk.trim() : `0x${pk.trim()}`;
    if (!/^0x[0-9a-fA-F]{64}$/.test(k)) throw new Error('Private key nggak valid (harus 64 karakter hex).');
    return k;
  };
  const enc = (text) => {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
    return [iv, c.getAuthTag(), data].map((b) => b.toString('base64')).join('.');
  };
  const dec = (blob) => {
    const [iv, tag, data] = blob.split('.').map((s) => Buffer.from(s, 'base64'));
    const d = createDecipheriv('aes-256-gcm', key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]).toString('utf8');
  };

  function persist() {
    mkdirSync(dataDir, { recursive: true });
    const out = {
      active,
      wallets: [...wallets.values()]
        .filter((w) => w.source === 'chat')
        .map((w) => ({ name: w.name, address: w.address, enc: enc(w.pk) })),
    };
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(out, null, 2), { mode: 0o600 });
    renameSync(tmp, file);
  }

  function put(pk, name, source) {
    const k = normPk(pk);
    const account = privateKeyToAccount(k);
    if (wallets.has(account.address)) return wallets.get(account.address);
    const w = { name: name || `Wallet ${wallets.size + 1}`, pk: k, address: account.address, account, source };
    wallets.set(account.address, w);
    return w;
  }

  // load env wallets
  envKeys.forEach((pk, i) => put(pk, `Env ${i + 1}`, 'env'));

  // load saved wallets
  if (existsSync(file)) {
    saved = JSON.parse(readFileSync(file, 'utf8'));
    for (const w of saved.wallets || []) {
      try {
        put(dec(w.enc), w.name, 'chat');
      } catch {
        console.warn(`⚠️ Gagal buka wallet ${w.address} (WALLET_SECRET beda?)`);
      }
    }
  }
  active = saved.active && wallets.has(saved.active) ? saved.active : [...wallets.keys()][0] || null;

  return {
    list: () => [...wallets.values()],
    get: (address) => wallets.get(address),
    getActive: () => (active ? wallets.get(active) : null),
    setActive(address) {
      if (!wallets.has(address)) throw new Error('Wallet nggak ditemukan.');
      active = address;
      persist();
      return wallets.get(address);
    },
    add(pk, name) {
      const w = put(pk, name, 'chat');
      if (!active) active = w.address;
      persist();
      return w;
    },
    generate(name) {
      const w = put(generatePrivateKey(), name, 'chat');
      if (!active) active = w.address;
      persist();
      return w;
    },
    rename(address, name) {
      const w = wallets.get(address);
      if (!w) throw new Error('Wallet nggak ditemukan.');
      w.name = name;
      persist();
    },
    remove(address) {
      const w = wallets.get(address);
      if (!w) throw new Error('Wallet nggak ditemukan.');
      if (w.source === 'env') throw new Error('Wallet dari env cuma bisa dihapus lewat Variables.');
      wallets.delete(address);
      if (active === address) active = [...wallets.keys()][0] || null;
      persist();
    },
    next(address) {
      const keys = [...wallets.keys()];
      if (!keys.length) return null;
      const i = keys.indexOf(address);
      return keys[(i + 1) % keys.length];
    },
  };
}

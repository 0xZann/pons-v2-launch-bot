import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const pk = generatePrivateKey();
const account = privateKeyToAccount(pk);
console.log('Address    :', account.address);
console.log('PRIVATE_KEY:', pk);
console.log('\nSimpan private key ini di .env, jangan dibagikan ke siapa pun.');

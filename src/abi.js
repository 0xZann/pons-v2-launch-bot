// Pons V2 contracts on Robinhood Chain (chain id 4663)
// Source: docs.ponsfamily.com/developers (launching, contracts, events)
export const PONS = {
  factory: '0x7eD598BcEf8bd9Edd8C97A195C6d13f40801EC7e',
  router: '0xe33E9E479dF8802cb0866d5d05258bEc4cF62948', // PonsV2LaunchAndBuy
  feeEscrow: '0xd3AFEB2a57f70eF218Aa82451c51B2fb0416Ac9e',
};

const socials = {
  name: 'socials',
  type: 'tuple',
  components: [
    { name: 'twitter', type: 'string' },
    { name: 'telegram', type: 'string' },
    { name: 'discord', type: 'string' },
    { name: 'website', type: 'string' },
    { name: 'farcaster', type: 'string' },
  ],
};

const tokenParams = {
  name: 'params',
  type: 'tuple',
  components: [
    { name: 'name', type: 'string' },
    { name: 'symbol', type: 'string' },
    { name: 'logo', type: 'string' },
    { name: 'description', type: 'string' },
    socials,
    { name: 'creatorFeeRecipient', type: 'address' },
    { name: 'creatorTaxBps', type: 'uint16' },
    { name: 'buybackEnabled', type: 'bool' },
    { name: 'expectedEconomics', type: 'bytes32' },
    { name: 'salt', type: 'bytes32' },
  ],
};

const errors = [
  'LaunchConfigDisabled',
  'LaunchEconomicsMismatch',
  'MetadataTooLong',
  'ExemptionListTooLong',
  'NotApprovedLauncher',
  'ZeroAddress',
  'PairTokenNotApproved',
  'LaunchFeeNotPaid',
  'InvalidTokenParams',
  'CreatorTaxTooHigh',
  'InvalidLaunchConfigId',
  'NotWhitelisted',
].map((name) => ({ type: 'error', name, inputs: [] }));

errors.push({
  type: 'error',
  name: 'NativeValueMismatch',
  inputs: [
    { name: 'sent', type: 'uint256' },
    { name: 'expected', type: 'uint256' },
  ],
});

export const launchTokenWithExemptions = {
  type: 'function',
  name: 'launchToken',
  stateMutability: 'payable',
  inputs: [
    tokenParams,
    { name: 'launchConfigId', type: 'uint256' },
    { name: 'pairToken', type: 'address' },
    { name: 'snipeTaxExemptions', type: 'address[]' },
  ],
  outputs: [
    { name: 'token', type: 'address' },
    { name: 'curve', type: 'address' },
  ],
};

export const factoryAbi = [
  launchTokenWithExemptions,
  {
    type: 'function',
    name: 'launchFee',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'canLaunch',
    stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ type: 'bool' }],
  },
  {
    type: 'function',
    name: 'launchConfigCount',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'getLaunchConfig',
    stateMutability: 'view',
    inputs: [{ name: 'id', type: 'uint256' }],
    outputs: [
      {
        type: 'tuple',
        components: [
          { name: 'supply', type: 'uint256' },
          { name: 'curveFeeBps', type: 'uint256' },
          { name: 'phantomQuote', type: 'uint256' },
          { name: 'graduationThreshold', type: 'uint256' },
          { name: 'poolFee', type: 'uint24' },
          { name: 'tickSpacing', type: 'int24' },
          { name: 'enabled', type: 'bool' },
        ],
      },
    ],
  },
  {
    type: 'function',
    name: 'previewLaunchEconomics',
    stateMutability: 'view',
    inputs: [
      { name: 'launchConfigId', type: 'uint256' },
      { name: 'pairToken', type: 'address' },
    ],
    outputs: [{ type: 'bytes32' }],
  },
  {
    type: 'event',
    name: 'TokenLaunched',
    inputs: [
      { name: 'token', type: 'address', indexed: true },
      { name: 'curve', type: 'address', indexed: true },
      { name: 'deployer', type: 'address', indexed: true },
      { name: 'pairToken', type: 'address', indexed: false },
      { name: 'launchConfigId', type: 'uint256', indexed: false },
      { name: 'graduationThreshold', type: 'uint256', indexed: false },
    ],
  },
  ...errors,
];

export const launchAndBuy = {
  type: 'function',
  name: 'launchAndBuy',
  stateMutability: 'payable',
  inputs: [
    tokenParams,
    { name: 'launchConfigId', type: 'uint256' },
    { name: 'pairToken', type: 'address' },
    { name: 'quoteIn', type: 'uint256' },
    { name: 'minTokensOut', type: 'uint256' },
    { name: 'recipient', type: 'address' },
    { name: 'snipeTaxExemptions', type: 'address[]' },
  ],
  outputs: [
    { name: 'token', type: 'address' },
    { name: 'curve', type: 'address' },
    { name: 'tokensOut', type: 'uint256' },
  ],
};

export const routerAbi = [launchAndBuy, ...errors];

// Creator fees are credited to the fee escrow after a sweep; creators claim from there.
// Source: docs.ponsfamily.com/developers/fees-and-claims
export const escrowAbi = [
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ name: 'recipient', type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'claim', stateMutability: 'nonpayable', inputs: [], outputs: [] },
];

export const curveAbi = [
  { type: 'function', name: 'quoteFeeBalance', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'creatorTaxBalance', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'sweepFees', stateMutability: 'nonpayable', inputs: [{ name: 'minBuybackTokensOut', type: 'uint256' }], outputs: [] },
];

export const pairAbi = [
  { type: 'function', name: 'approvedPairTokens', stateMutability: 'view', inputs: [{ name: 'pairToken', type: 'address' }], outputs: [{ type: 'bool' }] },
  {
    type: 'function',
    name: 'pairTokenEconomics',
    stateMutability: 'view',
    inputs: [{ name: 'pairToken', type: 'address' }],
    outputs: [
      { name: 'phantomQuote', type: 'uint256' },
      { name: 'graduationThreshold', type: 'uint256' },
      { name: 'decimals', type: 'uint8' },
    ],
  },
];

export const escrowTokenAbi = [
  { type: 'function', name: 'balanceOfToken', stateMutability: 'view', inputs: [{ name: 'recipient', type: 'address' }, { name: 'token', type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'claimToken', stateMutability: 'nonpayable', inputs: [{ name: 'token', type: 'address' }], outputs: [] },
];

// Quick-pick pairs. Each one is still checked on-chain (approvedPairTokens) before use.
export const PRESET_PAIRS = [
  { symbol: 'ETH', address: '0x0000000000000000000000000000000000000000' },
  { symbol: 'USDG', address: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168' },
  { symbol: 'PONS', address: '0x39dBED3a2bd333467115dE45665cC57F813C4571' },
];

export const curveTradeAbi = [
  { type: 'function', name: 'sell', stateMutability: 'nonpayable', inputs: [{ name: 'tokensIn', type: 'uint256' }, { name: 'minQuoteOut', type: 'uint256' }, { name: 'recipient', type: 'address' }], outputs: [{ name: 'quoteOut', type: 'uint256' }] },
  { type: 'function', name: 'readyToGraduate', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
];

import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const root = new URL('../node_modules/@cloudflare/workers-oauth-provider/', import.meta.url);
const packageInfo = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
if (packageInfo.version !== '1.4.0') throw new Error('Review the OAuth lifecycle patch for this SDK version.');

const check = process.argv[2] === '--check';
if (process.argv.length > (check ? 3 : 2)) throw new Error('Unexpected OAuth SDK patch argument.');

const persistenceHook = grantType => `\n\t\tif (this.options.perchTokenPersisted) await this.options.perchTokenPersisted({
			env, grantType: "${grantType}", userId, sdkGrantId: grantId,
			registryGrantId: grantData.metadata?.grantId, clientId: clientInfo.clientId,
			generation: await generateTokenId(tokenResponse.access_token)
		});`;

const codeAnchor = '\t\tif (refreshToken) tokenResponse.refresh_token = refreshToken;';
const refreshAnchor = '\t\t\trefresh_token: newRefreshToken,\n\t\t\tscope: tokenScopes.join(" "),\n\t\t\tresource: audience\n\t\t};';
const revocationAnchor = '\t\tif (grantData.clientId !== clientInfo.clientId) return false;\n\t\tawait this.createOAuthHelpers(env).revokeGrant(grantId, userId);';
const replayAnchor = `\t\tif (!grantData.authCodeWrappedKey) {
			try {
				await this.createOAuthHelpers(env).revokeGrant(grantId, userId);
			} catch {}`;
const denialAnchor = '\t\t\tif (error instanceof OAuthError && error.code === "invalid_grant") try {';
const storageErrorAnchor = '\t\tif (!this.isKvRateLimitError(error)) return;';
const revocationHandler = '\t\t\tif (parsed.isRevocationRequest) response = await this.revokeToken(parsed.body, parsed.clientInfo, env);';
const callbackType = '  tokenExchangeCallback?: (options: TokenExchangeCallbackOptions<Env>) => Promise<TokenExchangeCallbackResult | void> | TokenExchangeCallbackResult | void;';
const fencedRevocation = (cause, indent) => [
  `const lifecycle = {env, userId, sdkGrantId: grantId, registryGrantId: grantData.metadata?.grantId,`,
  `\tclientId: clientInfo.clientId, cause: "${cause}"};`,
  'await this.options.perchBeforeGrantRevocation?.(lifecycle);',
  'try {',
  '\tawait this.createOAuthHelpers(env).revokeGrant(grantId, userId);',
  '} catch (error) {',
  '\tif (!this.options.perchBeforeGrantRevocation) throw error;',
  '\tthrow new OAuthError("temporarily_unavailable", {statusCode: 503, description: "Grant cleanup will be retried."});',
  '}',
  'await this.options.perchAfterGrantRevocation?.(lifecycle);',
].map(line => indent + line).join('\n');

const patches = [
  {
    file: 'dist/oauth-provider.js',
    upstream: 'f89184d5472b201a522a180b99f9ecf891fd6d038a8aae60f3f60a2696828dd6',
    changes: [
      [codeAnchor, codeAnchor + persistenceHook('authorization_code')],
      [refreshAnchor, refreshAnchor + persistenceHook('refresh_token')],
      [revocationAnchor, '\t\tif (grantData.clientId !== clientInfo.clientId) return false;\n'+fencedRevocation('refresh_token','\t\t')],
      [replayAnchor, `\t\tif (!grantData.authCodeWrappedKey) {
			if (this.options.perchBeforeGrantRevocation) {
				this.resolveTokenResource(body.resource, grantData);
${fencedRevocation('authorization_code_replay','\t\t\t\t')}
			} else {
				try {
					await this.createOAuthHelpers(env).revokeGrant(grantId, userId);
				} catch {}
			}`],
      [denialAnchor, '\t\t\tif (!this.options.perchBeforeGrantRevocation && error instanceof OAuthError && error.code === "invalid_grant") try {'],
      [storageErrorAnchor, `\t\tif (!this.isKvRateLimitError(error)) {
			if (!this.options.perchTokenPersisted) return;
			throw new OAuthError("temporarily_unavailable", {
				description: "Token persistence is temporarily unavailable", statusCode: 503
			});
		}`],
      [revocationHandler, `\t\t\tif (parsed.isRevocationRequest) {
				try {
					response = await this.revokeToken(parsed.body, parsed.clientInfo, env);
				} catch (error) {
					response = this.createOAuthErrorResponse(error);
					if (!response) throw error;
				}
			}`],
    ],
    marker: '\nexport const perchOAuthLifecyclePatchVersion = 2;\n',
  },
  {
    file: 'dist/oauth-provider.d.ts',
    upstream: '2b07382b0e931dea042c4be8da0d9c6021cdd4216b4f4cf46e5509bd5d62ab18',
    changes: [[callbackType, `${callbackType}
  /** Perch lifecycle observation after the SDK's Grant and access-token writes. */
  perchTokenPersisted?: (event: PerchOAuthGrantEvent<Env> & {
    grantType: 'authorization_code' | 'refresh_token'; generation: string;
  }) => Promise<void>;
  /** Fence verified refresh-token revocation or consumed code replay before deleting the SDK Grant.
   * When configured, a token callback denial keeps its evidence until authoritative cleanup. */
  perchBeforeGrantRevocation?: (event: PerchOAuthRevocationEvent<Env>) => Promise<void>;
  perchAfterGrantRevocation?: (event: PerchOAuthRevocationEvent<Env>) => Promise<void>;`]],
    marker: `\nexport declare const perchOAuthLifecyclePatchVersion: 2;
export interface PerchOAuthGrantEvent<Env> {
  env: Env;
  userId: string;
  sdkGrantId: string;
  registryGrantId: unknown;
  clientId: string;
}
export type PerchOAuthRevocationEvent<Env> = PerchOAuthGrantEvent<Env> & {
  cause: 'refresh_token' | 'authorization_code_replay';
};
`,
  },
];

function replaceOne(content, from, to) {
  const index = content.indexOf(from);
  if (index < 0 || content.indexOf(from, index + from.length) !== -1)
    throw new Error('The pinned OAuth lifecycle patch anchor is missing or ambiguous.');
  return content.slice(0, index) + to + content.slice(index + from.length);
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

const files = await Promise.all(patches.map(async ({file, upstream, changes, marker}) => {
  const url = new URL(file, root);
  const current = await readFile(url, 'utf8');
  if (current.endsWith(marker)) {
    const restored = changes.slice().reverse().reduce((body, [before, after]) => replaceOne(body, after, before),
      current.slice(0, -marker.length));
    if (digest(restored) === upstream) return {url};
  }
  if (check || digest(current) !== upstream) throw new Error(`OAuth lifecycle patch verification failed for ${file}.`);
  return {url, replacement: changes.reduce((body, [before, after]) => replaceOne(body, before, after), current) + marker};
}));
for (const {url, replacement} of files) {
  if (replacement !== undefined) await writeFile(url, replacement);
}

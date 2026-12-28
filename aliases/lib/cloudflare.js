/*
 * The few Cloudflare API calls Email Routing takes, with errors put the way a
 * person can act on.
 *
 * CLOUDFLARE_API_BASE points it somewhere else, for testing against a stand-in.
 */

const API = process.env.CLOUDFLARE_API_BASE || 'https://api.cloudflare.com/client/v4';

/* What a token needs, named as Cloudflare's token page names them. */
export const PERMISSIONS = [
    'Account › Email Routing Addresses › Edit',
    'Zone › Email Routing Rules › Edit',
    'Zone › Zone Settings › Edit',
    'Zone › Zone › Read',
];

export class CloudflareError extends Error {
    constructor(message, status = 502, code = null) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

export async function call(token, method, apiPath, body) {
    let res;
    try {
        res = await fetch(`${API}${apiPath}`, {
            method,
            headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(30_000),
        });
    } catch (err) {
        throw new CloudflareError(`Could not reach Cloudflare: ${err.cause?.code || err.message}`);
    }
    let data = null;
    try {
        data = await res.json();
    } catch {
        /* not JSON */
    }
    if (!res.ok || data?.success === false) {
        const errors = data?.errors ?? [];
        const detail = errors.map((e) => e.message).filter(Boolean).join('; ');
        const code = errors[0]?.code ?? null;
        if (res.status === 401) throw new CloudflareError('Cloudflare did not accept that API token. Check it was copied whole.', 400, code);
        if (res.status === 403 || errors.some((e) => e.code === 10000)) {
            throw new CloudflareError(
                `The API token is missing a permission. It needs ${PERMISSIONS.join(', ')}.${detail ? ` Cloudflare said: ${detail}` : ''}`,
                400,
                code,
            );
        }
        throw new CloudflareError(detail || `Cloudflare answered ${res.status}.`, res.status >= 500 ? 502 : 400, code);
    }
    return { result: data?.result, info: data?.result_info };
}

/** Every page of a list, 50 at a time. */
async function all(token, apiPath) {
    const out = [];
    for (let page = 1; page <= 40; page++) {
        const sep = apiPath.includes('?') ? '&' : '?';
        const { result, info } = await call(token, 'GET', `${apiPath}${sep}page=${page}&per_page=50`);
        out.push(...(result ?? []));
        const pages = info?.total_pages ?? (info?.total_count ? Math.ceil(info.total_count / 50) : 1);
        if (!result?.length || page >= pages) break;
    }
    return out;
}

export async function listZones(token) {
    const zones = await all(token, '/zones?status=active');
    return zones.map((z) => ({ id: z.id, name: z.name, accountId: z.account?.id ?? null }));
}

/* Email Routing for a domain or subdomain: adds and locks its MX and SPF records. */
export const enableRouting = (token, zoneId, name) => call(token, 'POST', `/zones/${zoneId}/email/routing/dns`, { name });

export const listRules = (token, zoneId) => all(token, `/zones/${zoneId}/email/routing/rules`);
export const createRule = async (token, zoneId, rule) => (await call(token, 'POST', `/zones/${zoneId}/email/routing/rules`, rule)).result;
export const updateRule = async (token, zoneId, id, rule) => (await call(token, 'PUT', `/zones/${zoneId}/email/routing/rules/${id}`, rule)).result;
export const deleteRule = (token, zoneId, id) => call(token, 'DELETE', `/zones/${zoneId}/email/routing/rules/${id}`);

export const catchAll = async (token, zoneId) => (await call(token, 'GET', `/zones/${zoneId}/email/routing/rules/catch_all`)).result;

export const listAddresses = (token, accountId) => all(token, `/accounts/${accountId}/email/routing/addresses`);
export const addAddress = async (token, accountId, email) =>
    (await call(token, 'POST', `/accounts/${accountId}/email/routing/addresses`, { email })).result;
export const deleteAddress = (token, accountId, id) => call(token, 'DELETE', `/accounts/${accountId}/email/routing/addresses/${id}`);

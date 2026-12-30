import axios from 'axios';
import crypto from 'crypto';
import logger from './logger.js';

// Open API v1.0 (https://docs.fourthwall.com/api-reference): Basic auth with an "API user", which a super admin of the
// shop creates in the shop's settings under For developers. Lists answer { results, total, page, size, totalPages }.
const PLATFORM_BASE = `${process.env.FOURTHWALL_API_BASE_URL || 'https://api.fourthwall.com'}/open-api/v1.0`;
const STOREFRONT_BASE = process.env.FOURTHWALL_STOREFRONT_BASE_URL || 'https://storefront-api.fourthwall.com';
const DEFAULT_TIMEOUT_MS = 15_000;

export function basicAuthHeader(user, pass) {
    return 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
}

/** Is this webhook body signed with the shop's secret? X-Fourthwall-Hmac-SHA256 is base64 of HMAC-SHA256 over the raw body. */
export function verifyHmac(rawBody, signature, secret) {
    if (!signature || !secret || !(typeof rawBody === 'string' || Buffer.isBuffer(rawBody))) return false;
    const expected = crypto.createHmac('sha256', secret).update(rawBody).digest();
    const given = Buffer.from(String(signature).trim(), 'base64');
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/** What a failed answer means for the person who gave the login. */
export function buildErrorMessage(resp) {
    if (resp?.status === 401) return 'Fourthwall did not accept this API username and password.';
    if (resp?.status === 403) return 'This Fourthwall login may not do that. A super admin of the shop has to create the API user.';
    if (resp?.status === 404) return 'Fourthwall did not find that.';
    if (resp?.status === 429) return 'Fourthwall is busy. Try again in a minute.';
    const data = resp?.data || {};
    return `Fourthwall refused that: ${data.message || data.code || data.error || `HTTP ${resp?.status}`}`;
}

function makePlatformClient(apiUser, apiPass) {
    return axios.create({
        baseURL: PLATFORM_BASE,
        timeout: DEFAULT_TIMEOUT_MS,
        headers: {
            'Authorization': basicAuthHeader(apiUser, apiPass),
            'Accept': 'application/json',
            'Content-Type': 'application/json',
            'User-Agent': 'CertiFriedUtility/1.0 (+https://github.com/xXDeath420Xx)'
        },
        validateStatus: () => true
    });
}

function makeStorefrontClient(storefrontToken) {
    // Storefront API auth is a `storefront_token` *query parameter*, not a header
    // (verified empirically against https://storefront-api.fourthwall.com/v1/shop).
    return axios.create({
        baseURL: STOREFRONT_BASE,
        timeout: DEFAULT_TIMEOUT_MS,
        headers: { 'Accept': 'application/json', 'User-Agent': 'CertiFriedUtility/1.0' },
        params: storefrontToken ? { storefront_token: storefrontToken } : {},
        validateStatus: () => true
    });
}

/** The answer's body. A failure throws a sentence for people, marked `fourthwall`, with the status when there was one. */
async function requireOk(request) {
    let resp;
    try {
        resp = await request;
    } catch (err) {
        logger.warn('[FW API] no answer', { err: err.message });
        throw Object.assign(new Error('Fourthwall did not answer. Try again in a minute.'), { fourthwall: true });
    }
    if (resp.status >= 200 && resp.status < 300) return resp.data;
    throw Object.assign(new Error(buildErrorMessage(resp)), { fourthwall: true, status: resp.status, responseData: resp.data });
}

export function platformClient(apiUser, apiPass) {
    const c = makePlatformClient(apiUser, apiPass);
    const list = (path, { size = 25, ...params } = {}) => requireOk(c.get(path, { params: { size, ...params } }));
    return {
        getShop: () => requireOk(c.get('/shops/current')),
        // One webhook for all kinds of event. The answer has its id, never the signing secret.
        createWebhook: ({ url, allowedTypes }) => requireOk(c.post('/webhooks', { url, allowedTypes })),
        deleteWebhook: (id) => requireOk(c.delete(`/webhooks/${encodeURIComponent(id)}`)),
        listOrders: ({ since, size } = {}) => list('/order', { size, ...(since ? { 'createdAt[gt]': since } : {}) }),
        listDonations: ({ size } = {}) => list('/donations', { size }),
        listMembers: ({ size } = {}) => list('/memberships/members', { size }),
        listPromotions: ({ size } = {}) => list('/promotions', { size }),
    };
}

export function storefrontClient(storefrontToken) {
    const c = makeStorefrontClient(storefrontToken);
    return {
        getShop: () => requireOk(c.get('/v1/shop')),
        getProduct: (slug) => requireOk(c.get(`/v1/products/${encodeURIComponent(slug)}`)),
        getCollection: (slug) => requireOk(c.get(`/v1/collections/${encodeURIComponent(slug)}`)),
        listCollections: () => requireOk(c.get('/v1/collections')),
        searchProducts: (query) => requireOk(c.get('/v1/products', { params: { q: query } })),
    };
}

export default { platformClient, storefrontClient, verifyHmac, basicAuthHeader, buildErrorMessage };

// Neon Data API + Vercel Functions/Blob Drop-In Client
// Config values are injected at deploy time (Vercel build or GitHub Actions).
const NEON_DATA_API_URL = 'https://ep-withered-shape-bier818h.apirest.c-5.ap-southeast-1.aws.neon.tech/neondb/rest/v1'.replace(/\/+$/, '');
const RAW_NEON_AUTH_URL = '__NEON_AUTH_URL__';
const NEON_AUTH_URL = (
    !RAW_NEON_AUTH_URL || RAW_NEON_AUTH_URL === '__NEON_AUTH_URL__'
        ? NEON_DATA_API_URL.replace('.apirest.', '.neonauth.').replace(/\/rest\/v1\/?$/, '/auth')
        : RAW_NEON_AUTH_URL
).replace(/\/+$/, '');

const RAW_API_BASE_URL = 'https://br-green-darkness-bi6c5uy4-api.compute.c-5.ap-southeast-1.aws.neon.tech';
const API_BASE_URL = (
    !RAW_API_BASE_URL || RAW_API_BASE_URL === 'https://br-green-darkness-bi6c5uy4-api.compute.c-5.ap-southeast-1.aws.neon.tech'
        ? window.location.origin
        : RAW_API_BASE_URL
).replace(/\/+$/, '');

let cachedAnonToken = null;
let cachedAnonTokenExp = 0;
let inflightTokenPromise = null;

function parseJwtExp(jwt) {
    try {
        const payloadPart = jwt.split('.')[1];
        const rawBase64 = payloadPart.replace(/-/g, '+').replace(/_/g, '/');
        const padded = rawBase64.padEnd(rawBase64.length + ((4 - (rawBase64.length % 4)) % 4), '=');
        const json = JSON.parse(atob(padded));
        return typeof json.exp === 'number' ? json.exp * 1000 : Date.now() + 10 * 60 * 1000;
    } catch {
        return Date.now() + 10 * 60 * 1000;
    }
}

async function getNeonAnonToken(forceRefresh = false) {
    if (!forceRefresh && cachedAnonToken && Date.now() < cachedAnonTokenExp - 60000) {
        return cachedAnonToken;
    }
    if (!inflightTokenPromise) {
        inflightTokenPromise = fetch(`${NEON_AUTH_URL}/token/anonymous`)
            .then(async (res) => {
                if (!res.ok) throw new Error(`Neon auth token error (${res.status})`);
                const data = await res.json();
                cachedAnonToken = data.token;
                cachedAnonTokenExp = parseJwtExp(data.token);
                return cachedAnonToken;
            })
            .finally(() => {
                inflightTokenPromise = null;
            });
    }
    return inflightTokenPromise;
}

// Strip Supabase-specific duplicate `/rest/v1` prefix and attach a short-lived
// Neon anonymous JWT so @supabase/supabase-js talks directly to Neon Data API.
async function neonPostgrestFetch(input, init = {}) {
    const rawUrl = typeof input === 'string' ? input : input.url;
    const supabasePrefix = `${NEON_DATA_API_URL}/rest/v1`;
    const targetUrl = rawUrl.startsWith(supabasePrefix)
        ? NEON_DATA_API_URL + rawUrl.slice(supabasePrefix.length)
        : rawUrl;

    const buildHeaders = (token) => {
        const headers = new Headers(init.headers || (typeof input !== 'string' ? input.headers : undefined));
        headers.delete('apikey');
        headers.delete('x-client-info');
        headers.set('Authorization', `Bearer ${token}`);
        return headers;
    };

    const token = await getNeonAnonToken(false);
    let response = await fetch(targetUrl, { ...init, headers: buildHeaders(token) });

    if (response.status === 401) {
        const freshToken = await getNeonAnonToken(true);
        response = await fetch(targetUrl, { ...init, headers: buildHeaders(freshToken) });
    }

    return response;
}

const { createClient } = supabase;
const baseClient = createClient(NEON_DATA_API_URL, 'neon-anonymous-placeholder', {
    global: { fetch: neonPostgrestFetch },
    auth: { persistSession: false, autoRefreshToken: false },
});

// Cache uploaded Vercel Blob URLs so `getPublicUrl(path)` stays synchronous
// and 100% compatible with existing call sites.
const uploadedUrlCache = new Map();

const db = {
    from: (...args) => baseClient.from(...args),
    rpc: (...args) => baseClient.rpc(...args),

    storage: {
        from(bucket) {
            return {
                async upload(filePath, file) {
                    try {
                        const url = `${API_BASE_URL}/api/storage/upload?bucket=${encodeURIComponent(bucket)}&path=${encodeURIComponent(filePath)}`;
                        const res = await fetch(url, {
                            method: 'POST',
                            headers: {
                                'Content-Type': (file && file.type) || 'application/octet-stream',
                            },
                            body: file,
                        });

                        const payload = await res.json().catch(() => ({}));
                        if (!res.ok) {
                            return {
                                data: null,
                                error: new Error(payload.error || `Upload failed (${res.status})`),
                            };
                        }

                        uploadedUrlCache.set(`${bucket}/${filePath}`, payload.publicUrl);
                        return {
                            data: { path: payload.path, publicUrl: payload.publicUrl },
                            error: null,
                        };
                    } catch (err) {
                        return { data: null, error: err };
                    }
                },

                getPublicUrl(filePath) {
                    const publicUrl = uploadedUrlCache.get(`${bucket}/${filePath}`) || '';
                    return { data: { publicUrl } };
                },
            };
        },
    },

    functions: {
        async invoke(fnName, options = {}) {
            try {
                const res = await fetch(`${API_BASE_URL}/api/functions/${encodeURIComponent(fnName)}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(options.body ?? {}),
                });

                const payload = await res.json().catch(() => null);
                if (!res.ok) {
                    return {
                        data: payload,
                        error: new Error((payload && payload.error) || `Function ${fnName} failed (${res.status})`),
                    };
                }

                return { data: payload, error: null };
            } catch (err) {
                return { data: null, error: err };
            }
        },
    },
};

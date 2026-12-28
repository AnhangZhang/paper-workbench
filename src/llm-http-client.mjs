// OpenAI-compatible HTTP client & OAuth 2.0 Device Authorization Flow helper.
// Enables Paper Workbench to work with OpenAI, OpenRouter, Gemini OpenAI endpoint,
// DeepSeek, Ollama OpenAI endpoint, or any OAuth 2.0 Bearer-authenticated LLM API.

export async function startOAuthDeviceFlow({deviceAuthUrl, clientId, scope = ''}) {
  if (!deviceAuthUrl || !clientId) {
    throw new Error('deviceAuthUrl and clientId are required for OAuth Device Flow');
  }
  const body = new URLSearchParams({client_id: clientId});
  if (scope) body.set('scope', scope);

  const resp = await fetch(deviceAuthUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: body.toString(),
  });
  const text = await resp.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`OAuth device endpoint returned non-JSON (${resp.status}): ${text.slice(0, 200)}`);
  }
  if (!resp.ok || json.error) {
    throw new Error(`OAuth device flow failed: ${json.error_description || json.error || `HTTP ${resp.status}`}`);
  }
  return {
    deviceCode: json.device_code,
    userCode: json.user_code,
    verificationUri: json.verification_uri || json.verification_url || '',
    verificationUriComplete: json.verification_uri_complete || '',
    expiresIn: Number(json.expires_in) || 600,
    interval: Number(json.interval) || 5,
  };
}

export async function pollOAuthDeviceToken({tokenUrl, clientId, deviceCode}) {
  if (!tokenUrl || !clientId || !deviceCode) {
    throw new Error('tokenUrl, clientId, and deviceCode are required');
  }
  const body = new URLSearchParams({
    client_id: clientId,
    device_code: deviceCode,
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
  });

  const resp = await fetch(tokenUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: body.toString(),
  });
  const text = await resp.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`OAuth token endpoint returned non-JSON (${resp.status}): ${text.slice(0, 200)}`);
  }

  if (json.error === 'authorization_pending' || json.error === 'slow_down') {
    return {
      status: 'pending',
      error: json.error,
      interval: json.error === 'slow_down' ? 10 : 5,
    };
  }
  if (!resp.ok || json.error) {
    throw new Error(`OAuth token exchange failed: ${json.error_description || json.error || `HTTP ${resp.status}`}`);
  }
  if (!json.access_token) {
    throw new Error('OAuth token response did not include access_token');
  }

  const expiresIn = Number(json.expires_in);
  const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0
    ? new Date(Date.now() + expiresIn * 1000).toISOString()
    : '';

  return {
    status: 'authorized',
    accessToken: json.access_token,
    refreshToken: json.refresh_token || '',
    tokenType: json.token_type || 'Bearer',
    expiresAt,
  };
}

function normalizeBaseUrl(baseUrl) {
  return String(baseUrl || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
}

/**
 * Fetches model list from an OpenAI-compatible `/models` endpoint (zero inference).
 */
export async function listOpenAiCompatibleModels({baseUrl, token, timeoutMs = 15000} = {}) {
  const url = `${normalizeBaseUrl(baseUrl)}/models`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = {Accept: 'application/json'};
    if (token) headers.Authorization = `Bearer ${token}`;
    const resp = await fetch(url, {headers, signal: controller.signal});
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error(`HTTP ${resp.status}: ${errText.slice(0, 200)}`);
    }
    const json = await resp.json();
    const rawList = Array.isArray(json?.data) ? json.data : (Array.isArray(json) ? json : []);
    const models = rawList
      .map(m => String(m?.id || m?.name || '').trim())
      .filter(Boolean)
      .sort();
    return {ok: true, models};
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sends a chat completion request to an OpenAI-compatible `/chat/completions` endpoint.
 */
export async function callOpenAiCompatibleChat({
  baseUrl,
  token,
  model,
  prompt,
  systemPrompt = '',
  temperature = 0.2,
  timeoutMs = 180000,
  signal = undefined,
} = {}) {
  if (!model) throw new Error('Model name is required for OpenAI-compatible API call');
  const url = `${normalizeBaseUrl(baseUrl)}/chat/completions`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  signal?.addEventListener?.('abort', onAbort, {once: true});

  try {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (token) headers.Authorization = `Bearer ${token}`;

    const messages = [];
    if (systemPrompt) messages.push({role: 'system', content: systemPrompt});
    messages.push({role: 'user', content: String(prompt || '')});

    const resp = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        messages,
        temperature,
        stream: false,
      }),
      signal: controller.signal,
    });
    const text = await resp.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`LLM API returned non-JSON (${resp.status}): ${text.slice(0, 240)}`);
    }
    if (!resp.ok || json.error) {
      const msg = json.error?.message || json.error || `HTTP ${resp.status}`;
      throw new Error(`LLM API error: ${msg}`);
    }
    const content = json.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new Error('LLM API returned an empty response');
    }
    return {
      text: content.trim(),
      usage: json.usage || null,
      model: json.model || model,
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
  }
}

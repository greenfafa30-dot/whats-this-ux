import * as cheerio from 'cheerio';

export const config = {
  maxDuration: 60,
};

export default async function handler(req, res) {
  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { url, prompt, model, apiKey } = req.body;

  if (!url) {
    return res.status(400).json({ error: 'URL is required' });
  }

  try {
    new URL(url);
  } catch {
    return res.status(400).json({ error: '올바른 URL 형식이 아닙니다.' });
  }

  const resolvedKey = apiKey || process.env.GEMINI_API_KEY || process.env.OPENROUTER_API_KEY;
  if (!resolvedKey) {
    return res.status(400).json({
      error: 'API 키가 설정되지 않았습니다. Settings에서 Gemini API 키를 입력하거나, 서버 환경변수(GEMINI_API_KEY)를 설정하세요.',
    });
  }

  const resolvedModel = model || 'gemini-2.0-flash';
  const resolvedPrompt = prompt || 'Analyze this website and create a UX analysis report.';

  try {
    // 1. Scrape URL
    const pageContent = await scrapeUrl(url);

    // 2. Call Gemini API with streaming
    const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${resolvedModel}:streamGenerateContent?alt=sse&key=${resolvedKey}`;

    const geminiRes = await fetch(geminiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [{ text: `${resolvedPrompt}\n\nURL: ${url}\n\n--- 스크래핑된 내용 ---\n${pageContent}` }],
          },
        ],
        generationConfig: {
          temperature: 0.7,
          maxOutputTokens: 8192,
        },
      }),
    });

    if (!geminiRes.ok) {
      const errBody = await geminiRes.text();
      let errorMsg = `Gemini API 오류 (${geminiRes.status})`;
      try {
        const parsed = JSON.parse(errBody);
        if (parsed.error?.message) errorMsg = parsed.error.message;
      } catch {}

      if (geminiRes.status === 400) {
        errorMsg = 'API 키가 유효하지 않거나 모델명이 잘못되었습니다.';
      } else if (geminiRes.status === 403) {
        errorMsg = 'API 키 권한이 없습니다. Google AI Studio에서 키를 확인하세요.';
      } else if (geminiRes.status === 429) {
        errorMsg = 'API 요청 한도 초과. 잠시 후 다시 시도하세요.';
      }

      return res.status(geminiRes.status).json({ error: errorMsg });
    }

    // 3. Stream response via SSE (convert Gemini SSE to OpenAI-compatible SSE)
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    const reader = geminiRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (line.startsWith('data: ')) {
          const data = line.slice(6).trim();
          if (!data) continue;
          try {
            const parsed = JSON.parse(data);
            const text = parsed.candidates?.[0]?.content?.parts?.[0]?.text || '';
            if (text) {
              // Convert to OpenAI-compatible SSE format
              const chunk = JSON.stringify({
                choices: [{ delta: { content: text } }],
              });
              res.write(`data: ${chunk}\n\n`);
            }
          } catch {}
        }
      }
    }

    res.write('data: [DONE]\n\n');
    res.end();
  } catch (err) {
    if (!res.headersSent) {
      let errorMsg = err.message;
      if (err.message.includes('fetch') || err.message.includes('ECONNREFUSED')) {
        errorMsg = `웹사이트에 접근할 수 없습니다: ${url}`;
      } else if (err.message.includes('AbortError') || err.message.includes('timeout')) {
        errorMsg = `웹사이트 응답 시간 초과 (15초): ${url}`;
      }
      return res.status(500).json({ error: errorMsg });
    }
    res.end();
  }
}

async function scrapeUrl(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);

  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
        'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
        'Accept-Encoding': 'gzip, deflate, br',
        'Cache-Control': 'no-cache',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
        'Sec-Fetch-User': '?1',
        'Upgrade-Insecure-Requests': '1',
      },
      signal: controller.signal,
      redirect: 'follow',
    });

    if (!res.ok) {
      throw new Error(`웹사이트 접근 실패 (HTTP ${res.status})`);
    }

    const html = await res.text();
    const $ = cheerio.load(html);

    // Remove unnecessary elements
    $('script, style, nav, footer, iframe, noscript, svg, img, link, meta, header').remove();

    // Extract meaningful text
    const title = $('title').text().trim();
    const metaDesc = $('meta[name="description"]').attr('content') || '';
    const ogDesc = $('meta[property="og:description"]').attr('content') || '';
    const h1 = $('h1').map((_, el) => $(el).text().trim()).get().join(' | ');
    const h2 = $('h2').map((_, el) => $(el).text().trim()).get().slice(0, 10).join(' | ');
    const bodyText = $('body').text().replace(/\s+/g, ' ').trim();

    // Limit content length
    const maxLen = 10000;
    const truncated = bodyText.length > maxLen ? bodyText.slice(0, maxLen) + '...(truncated)' : bodyText;

    return [
      title && `Title: ${title}`,
      metaDesc && `Meta Description: ${metaDesc}`,
      ogDesc && ogDesc !== metaDesc && `OG Description: ${ogDesc}`,
      h1 && `H1: ${h1}`,
      h2 && `H2: ${h2}`,
      `Content: ${truncated}`,
    ].filter(Boolean).join('\n\n');
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Connecteur minimal vers un moteur d'inférence. Aucun SDK, aucune dépendance : `fetch` + SSE.
 *
 * Tous ces moteurs exposent une API compatible OpenAI (POST /v1/chat/completions) :
 *   vllm      vLLM            http://localhost:8000/v1   (vllm serve <modèle>)
 *   llamacpp  llama.cpp       http://localhost:8080/v1   (llama-server -m <modèle.gguf>)
 *   ollama    Ollama          http://localhost:11434/v1  (ollama serve)
 *   lmstudio  LM Studio       http://localhost:1234/v1
 *   openai    toute API compatible : MAR_BASE_URL + MAR_API_KEY
 *   mock      sans moteur : réponse déterministe, pour tester la plomberie hors ligne
 * TensorRT-LLM (trtllm-serve) et SGLang exposent aussi ce format : utilisez `openai` avec MAR_BASE_URL.
 * Pour Giggle Engine ou tout moteur à IPC propre, écrivez un MarEngine : l'interface tient en une méthode.
 *
 * Variables : MAR_ENGINE, MAR_MODEL (défaut selon le moteur), MAR_BASE_URL, MAR_API_KEY.
 */
export interface ChatMessage { role: 'system' | 'user' | 'assistant'; content: string }

export interface EngineReply {
  text: string;
  /** Tokens du prompt tels que rapportés par le moteur (si `usage` est renvoyé). */
  promptTokens?: number;
  completionTokens?: number;
  /** Délai jusqu'au premier fragment de texte reçu. */
  ttftMs?: number;
  totalMs: number;
}

export interface MarEngine {
  readonly name: string;
  chat(messages: ChatMessage[], options?: { maxTokens?: number; temperature?: number }): Promise<EngineReply>;
}

const DEFAULTS: Record<string, { baseUrl: string; model: string }> = {
  vllm: { baseUrl: 'http://localhost:8000/v1', model: '' },
  llamacpp: { baseUrl: 'http://localhost:8080/v1', model: 'local' },
  ollama: { baseUrl: 'http://localhost:11434/v1', model: 'llama3.2' },
  lmstudio: { baseUrl: 'http://localhost:1234/v1', model: 'local-model' },
  openai: { baseUrl: 'https://api.openai.com/v1', model: '' }
};

export function createEngine(kind = process.env.MAR_ENGINE ?? 'mock'): MarEngine {
  if (kind === 'mock') return mockEngine();
  const d = DEFAULTS[kind];
  if (!d) throw new Error(`Moteur inconnu : ${kind} (choix : mock, ${Object.keys(DEFAULTS).join(', ')})`);
  const baseUrl = (process.env.MAR_BASE_URL ?? d.baseUrl).replace(/\/$/, '');
  const model = process.env.MAR_MODEL ?? d.model;
  if (!model) throw new Error(`MAR_MODEL est requis pour le moteur ${kind}`);
  return openAICompatible(kind, baseUrl, model, process.env.MAR_API_KEY);
}

export function openAICompatible(name: string, baseUrl: string, model: string, apiKey?: string): MarEngine {
  return {
    name,
    async chat(messages, options = {}) {
      const t0 = performance.now();
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify({
          model, messages, stream: true, stream_options: { include_usage: true },
          max_tokens: options.maxTokens ?? 256, temperature: options.temperature ?? 0
        })
      });
      if (!res.ok || !res.body) throw new Error(`[${name}] HTTP ${res.status} : ${(await res.text().catch(() => '')).slice(0, 300)}`);
      let text = '', ttftMs: number | undefined, promptTokens: number | undefined, completionTokens: number | undefined, buf = '';
      const decoder = new TextDecoder();
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buf += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') continue;
          try {
            const j = JSON.parse(data);
            const delta: string | undefined = j.choices?.[0]?.delta?.content;
            if (delta) { if (ttftMs === undefined) ttftMs = performance.now() - t0; text += delta; }
            if (j.usage) { promptTokens = j.usage.prompt_tokens; completionTokens = j.usage.completion_tokens; }
          } catch { /* ligne SSE non JSON : ignorée */ }
        }
      }
      return { text, promptTokens, completionTokens, ttftMs, totalMs: performance.now() - t0 };
    }
  };
}

export function mockEngine(): MarEngine {
  return {
    name: 'mock',
    async chat(messages) {
      const last = messages[messages.length - 1]?.content ?? '';
      const promptTokens = messages.reduce((n, m) => n + Math.ceil(m.content.length / 4), 0);
      return { text: `[mock] reçu ${messages.length} message(s), dernier : ${last.slice(0, 40)}`, promptTokens, ttftMs: 1, totalMs: 2 };
    }
  };
}

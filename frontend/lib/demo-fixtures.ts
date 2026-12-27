/**
 * Read-only sample data for the frontend demo workspace (NXM-08).
 *
 * When a demo session is active there is no backend, so the configuration
 * pages would otherwise show 401 errors and empty lists. These fixtures give
 * every list page clearly-labelled "Sample" records instead. Nothing here is
 * presented as a live model answer or a real workspace.
 *
 * Only GET/HEAD requests to a small allow-list of list endpoints are answered.
 * Every write is rejected with 403 (read-only demo). Unknown routes pass
 * through unchanged so the rest of the app keeps its normal behaviour.
 */

import { isDemoSessionActive } from '@/lib/demo-auth';

const SAMPLE_AT = '2026-09-15T09:30:00Z';

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const page = (items: unknown[]) => ({
  data: { items, pages: 1, total: items.length },
});

export const SAMPLE_KNOWLEDGE_BASE = {
  id: 'sample-handbook-kb',
  name: 'Sample · Employee handbook',
  description:
    'Sample knowledge base with three policy documents (leave, expenses, onboarding).',
  updated_at: SAMPLE_AT,
  file_count: 3,
};

export const SAMPLE_KNOWLEDGE_BASE_FILES = [
  {
    id: 'sample-doc-leave',
    file_name: 'leave-policy-2026.md',
    status: 'completed',
    file_source: 'sample://leave-policy-2026.md',
    file_metadata: { title: 'Leave Policy 2026', source_url: null },
  },
  {
    id: 'sample-doc-expenses',
    file_name: 'expense-policy.md',
    status: 'completed',
    file_source: 'sample://expense-policy.md',
    file_metadata: { title: 'Expense Policy', source_url: null },
  },
  {
    id: 'sample-doc-onboarding',
    file_name: 'onboarding-checklist.md',
    status: 'completed',
    file_source: 'sample://onboarding-checklist.md',
    file_metadata: { title: 'Onboarding Checklist', source_url: null },
  },
];

export const SAMPLE_APPS = [
  {
    id: 'sample-app-leave-assistant',
    app_id: 'sample-leave-assistant',
    name: 'Sample · Leave assistant',
    description: 'Sample app grounded in the Employee handbook knowledge base.',
    enable_search: true,
    enable_agent: true,
    enable_chatdb: false,
    mcp_ids: [],
    kb_ids: [SAMPLE_KNOWLEDGE_BASE.id],
    model_id: 'sample-demo',
    updated_at: SAMPLE_AT,
    enable_input_guardrail: false,
    enable_output_guardrail: false,
    guardrail_hint: '',
    prompts: {},
  },
];

export const SAMPLE_EVALUATIONS = [
  {
    id: 'sample-eval-leave',
    name: 'Sample · Leave policy evaluation',
    description:
      'Sample finished evaluation run over three leave-policy questions.',
    created_at: SAMPLE_AT,
    dataset_count: 3,
    experiments_count: 1,
  },
];

export const SAMPLE_MCPS = [
  {
    id: 'sample-mcp-docs',
    name: 'Sample · Read-only docs tool',
    url: 'https://example.invalid/mcp/sample-docs',
    type: 'streamable_http',
    auth_token: '',
    need_token: false,
    enabled: false,
  },
];

export const SAMPLE_LLMS = [
  {
    id: 'sample-llm',
    model_id: 'sample-chat-model',
    source: 'Sample',
    model: 'Sample · Chat model',
    api_key: '',
    base_url: 'https://example.invalid/v1',
    max_context: 32000,
    context_window: 32000,
    max_tokens: 2048,
    enabled: false,
    vision_support: false,
    enable_thinking: false,
    temperature: 0.1,
  },
];

export const SAMPLE_EMBEDDINGS = [
  {
    id: 'sample-embedding',
    model_id: 'sample-embedding-model',
    model_name: 'Sample · Embedding model',
    type: 'OpenAICompatible',
    api_key: '',
    endpoint: 'https://example.invalid/v1/embeddings',
    dimension: 1024,
    embed_batch_size: 16,
    is_ready: false,
    is_default: false,
    is_multimodal: false,
  },
];

export const SAMPLE_RERANKERS = [
  {
    id: 'sample-reranker',
    model_id: 'sample-reranker-model',
    model_name: 'Sample · Reranker model',
    api_key: '',
    base_url: 'https://example.invalid/v1/rerank',
    type: 'OpenAICompatible',
    is_multimodal: false,
  },
];

/**
 * Return a fixture Response for a demo-session request, or null to let the
 * real fetch run. Writes are refused with 403 while a demo session is active.
 */
export function getDemoFixtureResponse(
  input: RequestInfo | URL,
  init?: RequestInit,
): Response | null {
  if (typeof window === 'undefined' || !isDemoSessionActive()) return null;

  const raw =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  let url: URL;
  try {
    url = new URL(raw, window.location.origin);
  } catch {
    return null;
  }
  if (!url.pathname.startsWith('/api/')) return null;

  const method = (init?.method || 'GET').toUpperCase();
  const isWrite = method !== 'GET' && method !== 'HEAD';

  if (isWrite) {
    // Read-only demo: refuse writes to the workspace config APIs so the UI
    // never looks like it saved something.
    if (url.pathname.startsWith('/api/config')) {
      return json(
        { detail: 'Read-only demo workspace. Changes are disabled.' },
        403,
      );
    }
    return null;
  }

  const p = url.pathname;
  switch (p) {
    case '/api/config/knowledgebases': {
      const q = (url.searchParams.get('query') || '').trim().toLowerCase();
      const matches =
        !q ||
        SAMPLE_KNOWLEDGE_BASE.name.toLowerCase().includes(q) ||
        SAMPLE_KNOWLEDGE_BASE.description.toLowerCase().includes(q);
      return json(page(matches ? [SAMPLE_KNOWLEDGE_BASE] : []));
    }
    case `/api/config/knowledgebases/${SAMPLE_KNOWLEDGE_BASE.id}/files`:
      return json(page(SAMPLE_KNOWLEDGE_BASE_FILES));
    case '/api/config/apps': {
      if (url.searchParams.get('app_id')) {
        return json({ data: SAMPLE_APPS[0] });
      }
      return json(page(SAMPLE_APPS));
    }
    case '/api/config/evaluation':
      return json(page(SAMPLE_EVALUATIONS));
    case '/api/config/mcps':
      return json(page(SAMPLE_MCPS));
    case '/api/config/llms':
      return json(page(SAMPLE_LLMS));
    case '/api/config/llms/groups':
      return json({
        code: 200,
        data: {
          groups: [
            {
              id: 'sample',
              label: 'Sample · Demo models',
              models: [{ id: 'sample-llm', model_id: 'sample-chat-model' }],
            },
          ],
        },
      });
    case '/api/threads':
      return json({ data: [] });
    case '/api/config/embeddings':
      return json(page(SAMPLE_EMBEDDINGS));
    case '/api/config/rerankers':
      return json(page(SAMPLE_RERANKERS));
    default:
      return null;
  }
}

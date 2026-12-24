import type { SoapText } from './clinical.js';

export const AI_SCRIBE_PROVIDERS = ['openai', 'anthropic', 'openai_compatible'] as const;
export type AiScribeProvider = (typeof AI_SCRIBE_PROVIDERS)[number];

export const AI_SCRIBE_PROVIDER_META: Record<AiScribeProvider, {
  label: string;
  defaultBaseUrl: string;
  defaultModel: string;
  customUrlEditable: boolean;
}> = {
  openai: {
    label: 'OpenAI',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    customUrlEditable: false,
  },
  anthropic: {
    label: 'Anthropic',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-3-5-haiku-latest',
    customUrlEditable: false,
  },
  openai_compatible: {
    label: 'OpenAI-compatible endpoint',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    customUrlEditable: true,
  },
};

export type AiSoapDraftStatus = 'pending_review' | 'accepted' | 'discarded';

export interface AiScribeConfigSummary {
  enabled: boolean;
  configured: boolean;
  provider: AiScribeProvider;
  base_url: string;
  model: string;
  has_api_key: boolean;
  api_key_hint: string | null;
  updated_at: string | null;
}

export interface AiSoapDraft {
  id: string;
  visit_id: string;
  author_id: string;
  author_name: string | null;
  provider: AiScribeProvider;
  model: string;
  transcript: string;
  generated: SoapText;
  status: AiSoapDraftStatus;
  reviewed_by: string | null;
  reviewer_name: string | null;
  reviewed_at: string | null;
  edited_before_accept: boolean;
  created_at: string;
}

export interface VisitAiDraftsResponse {
  configured: boolean;
  enabled: boolean;
  provider: AiScribeProvider | null;
  model: string | null;
  drafts: AiSoapDraft[];
}

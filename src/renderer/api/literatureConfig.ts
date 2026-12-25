import { apiFetch, apiGetJson, apiPostJson } from '@/api/apiFetch';
import type {
  LiteratureConfig,
  LiteratureConfigResponse,
  LiteratureConfigUpdatePayload,
  LiteratureConnectivityResponse,
} from '../../shared/literatureConfig';

export async function fetchLiteratureConfig(): Promise<LiteratureConfigResponse> {
  return apiGetJson<LiteratureConfigResponse>('/api/plugins/literature/config');
}

export async function saveLiteratureConfig(
  config: LiteratureConfigUpdatePayload,
): Promise<LiteratureConfigResponse> {
  const resp = await apiFetch('/api/plugins/literature/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(config),
  });
  return (await resp.json()) as LiteratureConfigResponse;
}

export async function testLiteratureConnectivity(
  config?: LiteratureConfig,
): Promise<LiteratureConnectivityResponse> {
  return apiPostJson<LiteratureConnectivityResponse>(
    '/api/plugins/literature/test',
    config ? { config } : {},
  );
}

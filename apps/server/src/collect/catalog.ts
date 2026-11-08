import type { MetricKind, MetricSource } from '@vllm-dashboard/shared';

export interface CatalogEntry {
  kind: MetricKind;
}

// Only allowlisted labels are kept, so a driver upgrade or hostname change does not split a series,
// and scraped text cannot grow the table without limit.
const VLLM_LABELS = ['engine', 'model_name', 'finished_reason', 'source'];
// GPU_I_* keep MIG instances apart.
const DCGM_LABELS = ['gpu', 'UUID', 'modelName', 'GPU_I_ID', 'GPU_I_PROFILE'];

const gauge: CatalogEntry = { kind: 'gauge' };
const counter: CatalogEntry = { kind: 'counter' };

// Names from vLLM vllm/v1/metrics/loggers.py and vllm/v1/spec_decode/metrics.py. Checked against
// v0.18.0 and again against v0.33.0, which the live 35B runs, with the same names, types and labels.
// 0.33 adds families this does not store (admission_rejections, num_requests_waiting_by_reason,
// prompt_tokens_cached_by_source, request_num_preemptions, tool_call_parser_invocations).
const VLLM_METRICS: Record<string, CatalogEntry> = {
  'vllm:num_requests_running': gauge,
  'vllm:num_requests_waiting': gauge,
  'vllm:kv_cache_usage_perc': gauge,
  'vllm:prompt_tokens_total': counter,
  'vllm:prompt_tokens_cached_total': counter,
  'vllm:generation_tokens_total': counter,
  'vllm:request_success_total': counter,
  'vllm:num_preemptions_total': counter,
  'vllm:prefix_cache_queries_total': counter,
  'vllm:prefix_cache_hits_total': counter,
  'vllm:spec_decode_num_drafts_total': counter,
  'vllm:spec_decode_num_draft_tokens_total': counter,
  'vllm:spec_decode_num_accepted_tokens_total': counter,
};

export const POWER_METRIC = 'DCGM_FI_DEV_BOARD_POWER_WATTS';

// Names from etc/default-counters.csv at dcgm-exporter tag 4.9.0, which matches the exporter half
// of the image tag in compose.yaml. These replaced DCGM_FI_DEV_POWER_USAGE and friends, and
// utilization became a 0 to 1 ratio. Update them together with the image.
const DCGM_METRICS: Record<string, CatalogEntry> = {
  [POWER_METRIC]: gauge,
  DCGM_FI_DEV_GPU_ENERGY_JOULES_TOTAL: counter,
  DCGM_FI_DEV_GPU_TEMP_CELSIUS: gauge,
  DCGM_FI_DEV_MEMORY_TEMP_CELSIUS: gauge,
  DCGM_FI_DEV_GPU_UTIL_RATIO: gauge,
  DCGM_FI_DEV_MEMORY_UTIL_RATIO: gauge,
  DCGM_FI_DEV_FB_USED_BYTES: gauge,
  DCGM_FI_DEV_FB_CAPACITY_BYTES: gauge,
  DCGM_FI_DEV_SM_CLOCK_HERTZ: gauge,
};

export interface SourceCatalog {
  source: MetricSource;
  metrics: Record<string, CatalogEntry>;
  labels: readonly string[];
}

export const VLLM_CATALOG: SourceCatalog = {
  source: 'vllm',
  metrics: VLLM_METRICS,
  labels: VLLM_LABELS,
};

export const DCGM_CATALOG: SourceCatalog = {
  source: 'dcgm',
  metrics: DCGM_METRICS,
  labels: DCGM_LABELS,
};

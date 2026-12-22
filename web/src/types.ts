export type AuthType = 'password' | 'key';
export type DeployMode = 'bundle' | 'source' | 'image';
export type DeployArch = 'v07_sandbox' | 'v03_lite';
export type DeployResourceProfile = '4c8g' | '2c4g' | '8c16g' | 'unlimited' | 'custom';

export interface BundleArmorPresetInfo {
  name: string;
  chars: number;
}

export interface LocalBundleInfo {
  filename: string;
  version: string;
  size_bytes: number;
  updated_at: string;
  sha256?: string;
  armor_presets?: BundleArmorPresetInfo[];
}
export type AccessMode = 'tunnel' | 'direct';
export type NodeStatus = 'unknown' | 'online' | 'deploying' | 'running' | 'stopped' | 'error';
export type NavTab =
  | 'dashboard'
  | 'connect'
  | 'nodes'
  | 'deploy'
  | 'llm'
  | 'probe'
  | 'ops'
  | 'templates'
  | 'kb'
  | 'dispatch'
  | 'sessions'
  | 'reports'
  | 'command'
  | 'cluster'
  | 'logs';

export interface OsInfo {
  id?: string;
  prettyName?: string;
  arch?: string;
  cpus?: number;
  memTotalMb?: number;
  memFreeMb?: number;
  diskFreeGb?: number;
  selinux?: string;
}

export interface DockerInfo {
  installed?: boolean;
  running?: boolean;
  version?: string;
  composeV2?: boolean;
  buildx?: boolean;
  dockerSock?: string;
  isPodman?: boolean;
  portBusy?: boolean;
  existingDeploy?: boolean;
  runningContainers?: number;
}

export interface NodePublic {
  id: string;
  name: string;
  host: string;
  ssh_port: number;
  ssh_user: string;
  auth_type: AuthType;
  has_ssh_password: boolean;
  has_ssh_private_key: boolean;
  has_ssh_passphrase: boolean;
  use_sudo: boolean;
  has_sudo_password: boolean;
  tags: string[];
  deploy_dir: string;
  deploy_mode: DeployMode;
  deploy_arch?: DeployArch;
  artex_bind_addr: string;
  artex_port: number;
  artex_url?: string;
  access_mode: AccessMode;
  status: NodeStatus;
  os_info: OsInfo;
  docker_info: DockerInfo;
  artex_version: string;
  artex_initialized: boolean;
  has_artex_password: boolean;
  has_artex_jwt: boolean;
  last_seen_at: string;
  last_error: string;
  created_at: string;
  updated_at: string;
}

export interface LLMTemplatePublic {
  id: string;
  name: string;
  format: 'anthropic' | 'openai' | 'openai-responses' | 'bedrock-gateway';
  base_url: string;
  proxy: string;
  model: string;
  api_key_hint: string;
  has_api_key: boolean;
  is_default: boolean;
  priority: number;
  streaming: boolean;
  context_window_k: number;
  max_tokens: number;
  created_at: string;
  updated_at: string;
}

export type GatewayProtocol = 'auto' | 'sub2api' | 'new-api';
export type DetectedGatewayProtocol = 'sub2api' | 'new-api';

export interface Sub2ApiConfigPublic {
  gateway_type?: GatewayProtocol;
  user_id?: string;
  base_url: string;
  email: string;
  enabled: boolean;
  has_admin_api_key: boolean;
  admin_api_key_hint: string;
  has_password: boolean;
  has_client_api_key: boolean;
  client_api_key_hint: string;
}

export interface Sub2ApiProfile {
  id: number | string;
  email: string;
  username: string;
  role: string;
  balance: number;
  frozen_balance: number;
  concurrency: number;
  status: string;
  total_recharged: number;
}

export interface Sub2ApiGroup {
  id: number;
  name: string;
  description: string;
  platform: string;
  rate_multiplier: number;
  is_exclusive: boolean;
  status: string;
  subscription_type: string;
  daily_limit_usd: number | null;
  weekly_limit_usd: number | null;
  monthly_limit_usd: number | null;
}

export interface Sub2ApiApiKeyPublic {
  id: string;
  name: string;
  key_hint: string;
  has_key: boolean;
  group_id: number | null;
  group_name: string;
  platform: string;
  status: string;
  quota: number;
  quota_used: number;
  current_concurrency: number;
  rate_limit_5h: number;
  rate_limit_1d: number;
  rate_limit_7d: number;
  usage_5h: number;
  usage_1d: number;
  usage_7d: number;
  expires_at: string;
  source: 'user' | 'admin_group' | 'client_config';
}

export interface Sub2ApiAccount {
  id: number;
  name: string;
  platform: string;
  type: string;
  concurrency: number;
  priority: number;
  rate_multiplier: number;
  status: string;
  error_message: string;
  last_used_at: string;
  expires_at: string;
}

export interface Sub2ApiModelStat {
  model: string;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cost: number;
  actual_cost: number;
}

export interface Sub2ApiDashboardStats {
  total_requests: number;
  today_requests: number;
  total_tokens: number;
  today_tokens: number;
  total_cost: number;
  today_cost: number;
  active_accounts: number;
  total_accounts: number;
  error_accounts: number;
  total_users: number;
  total_api_keys: number;
  active_api_keys: number;
}

export interface Sub2ApiDiscoveredModel {
  id: string;
  owned_by: string;
  suggested_format: 'anthropic' | 'openai' | 'openai-responses';
  suggested_base_url: string;
  suggested_name: string;
}

export interface Sub2ApiOverview {
  connected: boolean;
  gateway_type?: DetectedGatewayProtocol;
  system_name?: string;
  base_url: string;
  mode: 'admin_key' | 'jwt_admin' | 'jwt_user' | 'client_key' | 'none';
  version: string;
  profile: Sub2ApiProfile | null;
  dashboard_stats: Sub2ApiDashboardStats | null;
  model_stats: Sub2ApiModelStat[];
  groups: Sub2ApiGroup[];
  accounts: Sub2ApiAccount[];
  api_keys: Sub2ApiApiKeyPublic[];
  subscriptions: Array<Record<string, unknown>>;
  models: Sub2ApiDiscoveredModel[];
  warnings: string[];
  error: string;
  fetched_at: string;
}

export interface JobStepState {
  key: string;
  label: string;
  status: 'pending' | 'running' | 'success' | 'failed' | 'skipped';
  detail?: string;
}

export interface JobNodeRecord {
  id: string;
  job_id: string;
  node_id: string;
  node_name: string;
  status: 'pending' | 'running' | 'success' | 'failed';
  current_step: string;
  steps: JobStepState[];
  log_text: string;
  error: string;
  started_at: string;
  finished_at: string;
}

export interface JobRecord {
  id: string;
  kind: string;
  status: 'running' | 'completed' | 'partial' | 'failed';
  params: Record<string, unknown>;
  total_nodes: number;
  succeeded_nodes: number;
  failed_nodes: number;
  created_at: string;
  finished_at: string;
  nodes?: JobNodeRecord[];
}

export interface BackupRecord {
  id: string;
  node_id: string;
  node_name: string;
  file_path: string;
  file_name: string;
  size_bytes: number;
  sha256: string;
  includes_keys: boolean;
  created_at: string;
}

export interface TunnelInfo {
  nodeId: string;
  nodeName: string;
  localPort: number;
  remoteHost: string;
  remotePort: number;
  url: string;
  createdAt: string;
}

export interface HealthInfo {
  ok: boolean;
  auth_required: boolean;
  total_nodes: number;
  running_nodes: number;
  active_tunnels: number;
  defaults: {
    skills_dir: string;
    image_prefix: string;
    git_repo: string;
    git_branch: string;
    default_deploy_mode?: DeployMode;
    default_bundle_file?: string;
  };
}

export type DispatchStrategy = 'least_busy' | 'round_robin' | 'by_tag' | 'broadcast';
export type ScopeKindMode = 'auto' | 'subdomain' | 'root_domain' | 'ip' | 'cidr' | 'none';
export type TargetGateMode = 'auto' | 'on' | 'off';

export interface ClusterTaskCategoryItem {
  name: string;
  task_count: number;
  template_count: number;
  nodes: Array<{ id: string; name: string }>;
}

export interface AutoSyncScopeConfig {
  node_ids: string[];
  sync_snapshots: boolean;
  sync_sessions: boolean;
  sync_credentials: boolean;
}

export type InterceptAutoPolicy = 'manual' | 'allow_all' | 'deny_all';

export interface InterceptGuardNodeSyncResult {
  node_id: string;
  node_name: string;
  ok: boolean;
  supported: boolean;
  enabled: boolean;
  expires_at?: number;
  remaining_seconds?: number;
  error?: string;
}

export interface InterceptAutoPolicySummary {
  policy: InterceptAutoPolicy;
  last_checked_at: string;
  last_guard_sync_at: string;
  auto_handled_count: number;
  last_handled_at: string;
  guard_sync_nodes: InterceptGuardNodeSyncResult[];
}

export interface PendingScopeItem {
  id: number;
  task_id: string | number;
  kind: string;
  value: string;
  status: string;
  hits: number;
  first_seen?: string;
  last_seen?: string;
  _node_id: string;
  _node_name: string;
  _node_host?: string;
  _task_name?: string;
}

export interface PendingScopeAutoPolicySummary {
  policy: InterceptAutoPolicy;
  auto_notify_agent?: boolean;
  last_checked_at: string;
  auto_handled_count: number;
  last_handled_at: string;
  auto_notified_count?: number;
  last_notified_at?: string;
}

export interface SafeDeleteTaskTarget {
  node_id: string;
  task_id: string;
}

export interface SafeDeleteRescuedCredential {
  cred_hash: string;
  kind: string;
  provider_group?: string;
  label: string;
  domain: string;
  username: string;
  secret: string;
  secret_masked: string;
  note: string;
  context_snippet?: string;
  source_file?: string;
  node_id: string;
  node_name: string;
  task_id: string;
  task_name: string;
}

export interface SafeDeleteTaskPreflightItem {
  node_id: string;
  node_name: string;
  task_id: string;
  task_name: string;
  task_status: string;
  deletable: boolean;
  blocked_reason?: string;
  archived_activity_count: number;
  existing_credentials_count: number;
  has_task_report: boolean;
  remote_disk_bytes: number | null;
  remote_scan_status: 'scanned' | 'skipped' | 'error';
  remote_scan_error?: string;
  remote_files_scanned?: number;
  rescued_candidates: SafeDeleteRescuedCredential[];
}

export interface SafeDeletePreflightResponse {
  items: SafeDeleteTaskPreflightItem[];
  summary: {
    total_tasks: number;
    deletable_tasks: number;
    blocked_tasks: number;
    total_existing_credentials_to_preserve: number;
    total_rescued_candidates: number;
    total_archived_activities: number;
    total_remote_disk_bytes: number;
  };
}

export interface SafeDeleteExecuteTaskResult {
  node_id: string;
  node_name: string;
  task_id: string;
  task_name: string;
  ok: boolean;
  error?: string;
  preserved_credentials: number;
  rescued_saved: number;
  remote_deleted: boolean;
  remote_already_gone?: boolean;
  remote_files_deleted?: boolean;
  local_activities_deleted: number;
  local_session_deleted: boolean;
  report_kept: boolean;
}

export interface NodeDiskHealthItem {
  node_id: string;
  node_name: string;
  host: string;
  status: string;
  ok: boolean;
  error?: string;
  checked_at: string;
  disk_total_bytes: number;
  disk_used_bytes: number;
  disk_avail_bytes: number;
  disk_used_pct: number;
  alert_level: 'ok' | 'warn' | 'critical';
  tasks_bytes: number;
  tasks_dir_count: number;
  tasks_reclaimable_bytes?: number;
  tasks_reclaimable_count?: number;
  sessions_bytes: number;
  sessions_old_bytes: number;
  sessions_old_count: number;
  traffic_bytes: number;
  transcripts_bytes: number;
  docker_images_reclaimable_bytes: number;
  docker_unused_volumes: string[];
  docker_unused_volumes_bytes: number;
}

export interface NodeDiskCleanupResult {
  node_id: string;
  node_name: string;
  ok: boolean;
  error?: string;
  before_used_pct: number;
  after_used_pct: number;
  before_avail_bytes: number;
  after_avail_bytes: number;
  reclaimed_bytes: number;
  docker_images_pruned: boolean;
  docker_volumes_removed: string[];
  expired_sessions_removed: number;
  finished_tasks_removed?: string[];
  high_watermark_triggered?: boolean;
  running_gc_triggered?: boolean;
  via_http_api?: boolean;
}

export interface DiskAutoCleanupConfig {
  enabled: boolean;
  finished_task_retention_hours: number;
  check_interval_minutes: number;
  high_watermark_pct: number;
  critical_gc_watermark_pct?: number;
  pre_dispatch_cleanup?: boolean;
  pre_dispatch_watermark_pct?: number;
  pre_dispatch_max_finished_tasks?: number;
  prune_expired_sessions: boolean;
  session_expire_days: number;
  prune_docker_cache: boolean;
}

export interface DiskAutoCleanupStatus extends DiskAutoCleanupConfig {
  running: boolean;
  last_run_at: string;
  last_error: string;
  last_reclaimed_bytes: number;
  last_removed_task_dirs: number;
  last_nodes_cleaned: number;
}

export interface TaskAutoCompleteGuardConfig {
  enabled: boolean;
  max_runtime_hours: number;
  stall_minutes: number;
  stall_min_runtime_hours: number;
  skip_active_chat_minutes: number;
  zero_yield_hours?: number;
}

export interface AutoSyncStatus {
  enabled: boolean;
  interval_sec: number;
  intercept_auto_policy?: InterceptAutoPolicy;
  pending_scope_auto_policy?: InterceptAutoPolicy;
  webhook_configured: boolean;
  running: boolean;
  last_run_at: string;
  last_error: string;
  auto_watch_batches?: number;
  last_file_watch_at?: string;
  scope?: AutoSyncScopeConfig;
  task_guard?: {
    enabled: boolean;
    max_runtime_hours: number;
    stall_minutes: number;
    stall_min_runtime_hours: number;
    skip_active_chat_minutes: number;
    zero_yield_hours?: number;
    last_checked_at: string;
    auto_completed_count: number;
    last_triggered_at: string;
    last_triggered_task: string;
  };
  kb_sync?: {
    mode: KBSyncMode;
    interval_hours: number;
    running: boolean;
    last_run_at: string;
    last_error: string;
    last_pulled: number;
    last_pushed: number;
  };
  disk_cleanup?: DiskAutoCleanupStatus;
}

export type FleetLogLevel = 'info' | 'warn' | 'error';
export type FleetLogCategory =
  | 'dispatch'
  | 'file_watch'
  | 'template'
  | 'llm'
  | 'sub2api'
  | 'session'
  | 'intercept'
  | 'sync'
  | 'node'
  | 'kb'
  | 'system';

export interface FleetLogRecord {
  id: number;
  ts: string;
  level: FleetLogLevel;
  category: FleetLogCategory;
  node_id: string;
  node_name: string;
  title: string;
  detail: string;
}

export type FleetUiMode = 'simple' | 'pro';

export interface FleetEnabledModules {
  command: boolean;
  deploy: boolean;
  ops: boolean;
  sessions: boolean;
  reports: boolean;
  cluster: boolean;
  logs: boolean;
}

export interface FleetSettings {
  auto_sync_enabled: boolean;
  auto_sync_interval_sec: number;
  auto_sync_scope?: AutoSyncScopeConfig;
  intercept_auto_policy?: InterceptAutoPolicy;
  pending_scope_auto_policy?: InterceptAutoPolicy;
  pending_scope_auto_notify_agent?: boolean;
  task_auto_complete_guard?: TaskAutoCompleteGuardConfig;
  kb_sync?: KBSyncConfig;
  disk_auto_cleanup?: DiskAutoCleanupConfig;
  notify_webhook_url: string;
  ui_mode?: FleetUiMode;
  enabled_modules?: FleetEnabledModules;
  custom_deploy_mode?: DeployMode;
  custom_deploy_arch?: DeployArch;
  custom_bundle_file?: string;
  custom_resource_profile?: DeployResourceProfile;
  custom_image_prefix?: string;
  custom_image_tag?: string;
  custom_registry_user?: string;
  has_custom_registry_password?: boolean;
  custom_git_repo?: string;
  custom_git_branch?: string;
  has_custom_git_token?: boolean;
  has_artex_license_code?: boolean;
  artex_license_code_hint?: string;
}

export interface TaskReportRecord {
  node_id: string;
  task_id: string;
  node_name: string;
  task_name: string;
  task_status: string;
  findings_count: number;
  markdown: string;
  fetched_at: string;
  error: string;
}

export interface ClusterReportSummaryItem {
  node_id: string;
  node_name: string;
  task_id: string;
  task_name: string;
  task_status: string;
  findings_count: number;
  has_report: boolean;
  report_length: number;
  fetched_at: string;
  error: string;
}

export interface DirectProbeResult {
  ok: boolean;
  normalized_url: string;
  host: string;
  port: number;
  version: string;
  initialized: boolean;
  auth_ok: boolean;
  tasks_count: number;
  error: string;
}

export type AssetInterceptKind =
  | 'exact_domain'
  | 'exact_ip'
  | 'exact_url'
  | 'domain_suffix'
  | 'fuzzy_domain'
  | 'fuzzy_ip'
  | 'fuzzy_url'
  | 'cidr';

export type AssetInterceptAction = 'block' | 'allow';

export interface AssetInterceptRuleInput {
  action: AssetInterceptAction;
  kind: AssetInterceptKind;
  pattern: string;
  note: string;
  enabled: boolean;
}

export interface TaskCredentialInput {
  domain: string;
  username: string;
  password: string;
  note?: string;
}

export interface TemplateAttachmentRecord {
  id: string;
  template_id: string;
  original_name: string;
  stored_path: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  created_at: string;
}

export interface TaskTemplateRecord {
  id: string;
  name: string;
  category: string;
  name_template: string;
  description: string;
  goal: string;
  intercept_rules: AssetInterceptRuleInput[];
  credentials: TaskCredentialInput[];
  linked_task_hint: string;
  scope_mode: ScopeKindMode;
  timeout_seconds: number;
  plan_heartbeat_seconds: number;
  target_gate: boolean;
  target_gate_mode: TargetGateMode;
  seed_first_intent: boolean;
  llm_rotate: boolean;
  coverage_enabled: boolean;
  llm_template_ids: string[];
  attachments: TemplateAttachmentRecord[];
  created_at: string;
  updated_at: string;
}

export interface DispatchGroupInput {
  id?: string;
  label?: string;
  template_id?: string;
  template_name?: string;
  targets_text: string;
  node_ids?: string[];
  tag_filter?: string;
  strategy: DispatchStrategy;
  name_template?: string;
  category?: string;
  description_template: string;
  goal_template: string;
  intercept_rules?: AssetInterceptRuleInput[];
  credentials?: TaskCredentialInput[];
  source_task_ids?: string[];
  attachment_ids?: string[];
  llm_template_ids?: string[];
  auto_sync_missing_llm?: boolean;
  scope_mode: ScopeKindMode;
  timeout_seconds?: number;
  plan_heartbeat_seconds?: number;
  target_gate?: boolean;
  target_gate_mode?: TargetGateMode;
  seed_first_intent?: boolean;
  llm_rotate?: boolean;
  coverage_enabled?: boolean;
}

export interface DispatchPreview {
  targets_count: number;
  nodes_count: number;
  groups_count?: number;
  overlap_nodes?: Array<{ node_id: string; node_name: string; groups: string[] }>;
  assignments: Array<{
    group_index?: number;
    group_label?: string;
    template_name?: string;
    llm_names?: string[];
    node_id: string;
    node_name: string;
    target: string;
    name: string;
    scope_preview: string;
  }>;
}

export interface DispatchRecord {
  id: string;
  job_id: string;
  node_id: string;
  node_name: string;
  target: string;
  remote_task_id: string;
  status: 'success' | 'failed';
  error: string;
  group_label?: string;
  template_name?: string;
  created_at: string;
}

export interface SessionIndexRecord {
  task_created_at?: string;
  task_started_at?: string;
  task_finished_at?: string;
  runtime_seconds?: number;
  needs_human_decision?: boolean;
  node_id: string;
  task_id: string;
  node_name: string;
  task_name: string;
  task_status: string;
  goal_preview: string;
  main_session_count: number;
  current_main_seg: number;
  worker_count: number;
  active_worker_count: number;
  failed_worker_count: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  last_activity_seq: number;
  last_activity_ts: string;
  last_activity_summary: string;
  last_worker: string;
  has_pending_intercept: boolean;
  archived_count: number;
  credentials?: Array<Record<string, unknown>>;
  milestones?: Array<Record<string, unknown>>;
  collected_at: string;
  error: string;
}

export interface SsoSessionInfo {
  node_id: string;
  node_name: string;
  proxy_port: number;
  auto_logged_in: boolean;
  has_saved_password?: boolean;
  sso_error?: string;
  sso_url: string;
  direct_url: string;
}

export interface SessionHighlightItem {
  id: string;
  node_id: string;
  node_name: string;
  task_id: string;
  task_name: string;
  seq: number;
  ts: string;
  worker: string;
  kind: string;
  title: string;
  tags: string[];
  has_table: boolean;
  content: string;
}

export type CredentialAiTier = 'paid' | 'low_tier' | 'free' | 'invalid' | 'mock' | 'unverified';

export type OpenAiCreditsBonusStatus = 'confirmed_bonus' | 'confirmed_paid' | 'unknown';

export interface CredentialAiTagSummary {
  tier: CredentialAiTier;
  sub_provider: string;
  base_url: string;
  summary: string;
  model_used?: string;
  updated_at?: string;
  models_sample?: string[];
  rate_limit_tpm?: number;
  rate_limit_rpm?: number;
  credits_bonus_status?: OpenAiCreditsBonusStatus;
}

export type RotationPoolFamily = 'oai' | 'claude' | 'gemini';

export type RotationPoolEntryStatus = 'active' | 'disabled' | 'deleted' | 'error';

export interface CredentialRotationEntry {
  cred_key_hash: string;
  provider_group: string;
  pool_family: RotationPoolFamily;
  alias_model: string;
  upstream_model: string;
  new_api_group: string;
  new_api_channel_id: number;
  new_api_channel_name: string;
  llm_template_id: string;
  status: RotationPoolEntryStatus;
  last_error: string;
  added_at: string;
  updated_at: string;
}

export interface DeepSeekAutoPoolConfig {
  enabled: boolean;
  target_groups: string;
  preferred_model: 'deepseek-flash' | 'deepseek-v4-pro';
  include_ds_relays: boolean;
  include_flagship_relays: boolean;
  min_balance_usd: number;
  min_balance_cny: number;
  high_balance_usd: number;
  high_balance_cny: number;
  auto_cleanup_exhausted: boolean;
  sync_interval_minutes: number;
}

export interface CredentialRotationPoolStatus {
  group: string;
  gateway_configured: boolean;
  gateway_base_url: string;
  gateway_type: string;
  admin_auth_ready: boolean;
  entries: CredentialRotationEntry[];
  summary: {
    total: number;
    active: number;
    disabled: number;
    by_family: Record<RotationPoolFamily, number>;
  };
  templates: Array<{ id: string; name: string; model: string; priority: number }>;
  auto_pool_config?: DeepSeekAutoPoolConfig;
  opt_out_count?: number;
}

export type KBSyncMode = 'off' | 'semi_auto' | 'full_auto';
export type KBScopeType = 'generic' | 'incident';
export type KBReviewStatus = 'pending' | 'approved' | 'rejected' | 'deleted';

export interface KBSyncConfig {
  mode: KBSyncMode;
  interval_hours: number;
}

export interface FleetKBEntry {
  code: string;
  title: string;
  component: string;
  category: string;
  polarity: 'positive' | 'context' | 'negative';
  kind: string;
  severity: string;
  tags: string[];
  cve: string;
  summary: string;
  usage: string;
  content: string;
  verified: boolean;
  scope_type: KBScopeType;
  scope_reason: string;
  review_status: KBReviewStatus;
  origin_node_id: string;
  origin_node_name: string;
  source: string;
  hit_count: number;
  synced_nodes: string[];
  created_at: string;
  updated_at: string;
  last_synced_at: string;
}

export interface FleetKBStats {
  total: number;
  approved: number;
  pending: number;
  rejected: number;
  deleted: number;
  generic: number;
  incident: number;
}

export interface KBSyncNodeSummary {
  node_id: string;
  node_name: string;
  ok: boolean;
  supported: boolean;
  pulled: number;
  skipped_incidents: number;
  new_entries: number;
  updated_entries: number;
  pushed: number;
  deleted_on_node: number;
  error?: string;
}

export interface KBSyncRunSummary {
  ok: boolean;
  action: 'sync' | 'pull' | 'push';
  mode: KBSyncMode;
  trigger: 'scheduler' | 'manual';
  synced_at: string;
  pulled_total: number;
  skipped_incidents: number;
  new_entries: number;
  auto_approved: number;
  queued_pending: number;
  pushed_total: number;
  tombstones_deleted: number;
  stats: FleetKBStats;
  by_node: KBSyncNodeSummary[];
}

export interface KBClusterDeleteResult {
  ok: boolean;
  code: string;
  review_status: KBReviewStatus;
  deleted_nodes: number;
  total_nodes: number;
  by_node: Array<{
    node_id: string;
    node_name: string;
    ok: boolean;
    supported: boolean;
    existed: boolean;
    deleted: boolean;
    error?: string;
  }>;
}

export type CredentialProbeAutoTiming = 'after_task_done' | 'realtime';

export type CredentialProbeTargetProvider =
  | 'openai'
  | 'anthropic'
  | 'gemini'
  | 'vertex'
  | 'azure_openai'
  | 'azure_claude'
  | 'aws_bedrock'
  | 'aws_claude'
  | 'openrouter'
  | 'zhipu'
  | 'moonshot'
  | 'deepseek'
  | 'xai';

export type CredentialProbeTargetModels = Record<CredentialProbeTargetProvider, string[]>;

export interface CredentialAiClassifyStatus {
  running: boolean;
  processed: number;
  total: number;
  classified: number;
  probed?: number;
  pending_unclassified: number;
  deferred_running_count?: number;
  auto_enabled: boolean;
  auto_archive_invalid?: boolean;
  auto_probe_timing?: CredentialProbeAutoTiming;
  zero_cost_only?: boolean;
  distributed_egress?: boolean;
  skip_paid_on_bulk?: boolean;
  skip_probe_providers?: string[];
  target_probe_models?: CredentialProbeTargetModels;
  default_target_probe_models?: CredentialProbeTargetModels;
  egress_nodes_available?: number;
  egress_mode?: 'child_nodes' | 'local_direct';
  probe_service_configured?: boolean;
  probe_engine?: 'remote_service' | 'remote_fallback' | 'builtin';
  mode?: 'all' | 'probe_only' | 'ai_only';
  last_run_at: string;
  last_error: string;
}

export interface AggregatedCredentialItem {
  id: string;
  source: 'task_credentials' | 'session_extract';
  kind: string;
  provider_group?: string;
  label: string;
  domain: string;
  username: string;
  secret: string;
  note: string;
  is_harvested?: boolean;
  ai_tag?: CredentialAiTagSummary;
  rotation_entry?: CredentialRotationEntry;
  archived_at?: string;
  sources: Array<{ node_id: string; node_name: string; task_id: string; task_name?: string; seq?: number }>;
}

export interface CredentialLookupEntry {
  query_token: string;
  suggested_secret: string;
  suggested_kind?: string;
  suggested_provider?: string;
  suggested_label?: string;
  status: 'active' | 'archived' | 'purged' | 'missing';
  matches: Array<{
    vault: 'active' | 'archived';
    item: AggregatedCredentialItem;
  }>;
  purged_info?: {
    dismissed_at: string;
    ai_tag?: {
      tier: string;
      sub_provider: string;
      base_url: string;
      summary: string;
    };
  };
}

export interface CredentialLookupResponse {
  entries: CredentialLookupEntry[];
  summary: {
    total: number;
    active: number;
    archived: number;
    purged: number;
    missing: number;
  };
}

export interface ClusterHighlightsResponse {
  highlights: SessionHighlightItem[];
  credentials: AggregatedCredentialItem[];
  credential_ai_status?: CredentialAiClassifyStatus;
  milestones: Array<
    Record<string, unknown> & {
      node_id: string;
      node_name: string;
      task_id: string;
      task_name: string;
    }
  >;
  totals: {
    sessions: number;
    highlights: number;
    credentials: number;
    milestones: number;
    archived_credentials?: number;
    purged_tombstones?: number;
    dismissed_credentials?: number;
  };
}

export interface AgentActivityItem {
  task_id?: string | number;
  seq: number;
  intent_id?: string;
  worker: string;
  ts: string;
  kind: string;
  tool?: string;
  tool_use_id?: string;
  is_error?: boolean;
  summary: string;
  detail?: string;
  main_seg?: number;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  metadata?: {
    llm_transition?: {
      mode?: string;
      reason?: string;
      previous?: { name?: string; model?: string };
      next?: { name?: string; model?: string };
    };
  };
}

export interface TaskIntentItem {
  id: string | number;
  title?: string;
  description?: string;
  state?: string;
  status?: string;
  worker?: string;
  created_at?: string;
}

export interface BroadcastResultItem {
  node_id: string;
  node_name: string;
  task_id: string;
  ok: boolean;
  mode?: string;
  reply?: string;
  error?: string;
}

export type BroadcastTemplateCategory = 'inspect' | 'steer' | 'harvest' | 'wrapup' | 'custom';

export interface BroadcastTemplateRecord {
  id: string;
  name: string;
  content: string;
  category?: BroadcastTemplateCategory;
  auto_collect_delay_sec?: number;
  is_default: boolean;
  updated_at: string;
}

export interface ArchivedSearchItem {
  node_id: string;
  task_id: string;
  seq: number;
  node_name: string;
  session_key: string;
  main_seg?: number;
  worker: string;
  ts: string;
  kind: string;
  tool: string;
  is_error: boolean;
  summary: string;
  detail: string;
}

export interface PendingInterceptItem {
  id: number;
  task_id?: string | null;
  agent_name: string;
  tool_name: string;
  tool_input: unknown;
  status: string;
  decision_source: string;
  reason: string;
  created_at: string;
  risk?: {
    level?: string;
    score?: number;
    reasons?: string[];
  };
  _node_id: string;
  _node_name: string;
  _node_host: string;
}

export interface ClusterTelemetry {
  totals: {
    calls: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    total_tokens: number;
    cost_eur: number;
    tripped_providers: number;
    degraded_providers: number;
  };
  by_node: Array<{
    node_id: string;
    node_name: string;
    synced_at: string;
    calls: number;
    input_tokens: number;
    output_tokens: number;
    total_tokens: number;
    cost_eur: number;
    by_profile: Array<Record<string, unknown>>;
  }>;
  pools: Array<{
    node_id: string;
    node_name: string;
    enabled: boolean;
    bind_fallback: boolean;
    chain: Array<{
      profile_id: string;
      name: string;
      model: string;
      format: string;
      priority: number;
      active: boolean;
      excluded: boolean;
      state: 'ok' | 'degraded' | 'tripped' | string;
      fails: number;
      trips: number;
      cooldown_secs?: number;
      last_error?: string;
    }>;
  }>;
}

export interface ClusterSummary {
  snapshots: Array<{
    node_id: string;
    node_name: string;
    synced_at: string;
    stats: Record<string, unknown>;
    finding_stats: Record<string, unknown>;
    task_count: number;
    finding_count: number;
    pending_intercepts_count?: number;
    sync_error: string;
  }>;
  totals: {
    nodes_synced: number;
    tasks: number;
    findings: number;
    deduped_findings?: number;
    pending_intercepts?: number;
    total_tokens?: number;
    cost_eur?: number;
    tripped_providers?: number;
    severity: {
      critical: number;
      high: number;
      medium: number;
      low: number;
      info: number;
    };
  };
  auto_sync?: AutoSyncStatus | null;
  tasks: Array<Record<string, unknown>>;
  findings: Array<Record<string, unknown>>;
  deduped_findings?: Array<Record<string, unknown>>;
}

export interface AttachmentScopeItem {
  kind: 'cidr' | 'ip' | 'subdomain' | 'root_domain';
  value: string;
}

export interface AttachmentScopeParseResult {
  parsed: boolean;
  scopes: AttachmentScopeItem[];
  raw_targets_count: number;
  sample_targets: string[];
  fallback_to_agent: boolean;
  note: string;
  total_targets?: number;
  new_targets_count?: number;
  duplicate_targets_count?: number;
  duplicate_samples?: string[];
  extracted_credentials_count?: number;
  sample_credentials?: Array<{ domain: string; username: string; note?: string }>;
}

export interface DispatchedAssetTargetRecord {
  target_key: string;
  display_value: string;
  scope_kind: string;
  source_file: string;
  batch_id: string;
  item_id: string;
  first_seen_at: string;
}

export interface AssetPoolSummary {
  total_targets: number;
  pending_queue_files: number;
  active_batches: number;
  default_queue_cap: number;
  recent_targets: DispatchedAssetTargetRecord[];
}

export interface FileBatchDedupSummary {
  checked: boolean;
  original_targets: number;
  new_targets: number;
  skipped_targets: number;
  skipped_files: string[];
}

export interface NodeIdleStatus {
  node_id: string;
  node_name: string;
  reachable: boolean;
  is_idle: boolean;
  running_count: number;
  queued_count: number;
  paused_count: number;
  total_tasks: number;
  next_seq?: number;
  in_flight: boolean;
  reason: string;
  error: string;
}

export interface RemoteNodeTaskTemplate {
  remote_id: number;
  name: string;
  description: string;
  goal: string;
  category: string;
  intercept_rules: AssetInterceptRuleInput[];
}

export interface FileDispatchBatchConfig {
  name_template: string;
  category: string;
  description_template: string;
  goal_template: string;
  intercept_rules: AssetInterceptRuleInput[];
  credentials: TaskCredentialInput[];
  source_task_ids: string[];
  template_attachment_ids?: string[];
  llm_template_ids: string[];
  auto_sync_missing_llm: boolean;
  scope_mode: ScopeKindMode;
  parse_scope_from_file: boolean;
  extract_credentials_from_file?: boolean;
  timeout_seconds: number;
  plan_heartbeat_seconds: number;
  target_gate: boolean;
  target_gate_mode: TargetGateMode;
  seed_first_intent: boolean;
  llm_rotate: boolean;
  coverage_enabled: boolean;
  node_ids: string[];
  tag_filter: string;
}

export type FileDispatchItemStatus = 'pending' | 'dispatching' | 'dispatched' | 'failed' | 'cancelled';
export type FileDispatchBatchStatus = 'active' | 'paused' | 'completed' | 'cancelled';

export interface FileDispatchItemRecord {
  id: string;
  batch_id: string;
  seq: number;
  attachment_id: string;
  file_name: string;
  size_bytes: number;
  status: FileDispatchItemStatus;
  parsed_scopes_count: number;
  parsed_scope_note: string;
  assigned_node_id: string;
  assigned_node_name: string;
  remote_task_id: string;
  error: string;
  dispatched_at: string;
  created_at: string;
  updated_at: string;
}

export interface FileDispatchBatchRecord {
  id: string;
  label: string;
  template_id: string;
  template_name: string;
  config: FileDispatchBatchConfig;
  paused_as_idle: boolean;
  auto_watch: boolean;
  status: FileDispatchBatchStatus;
  last_tick_at: string;
  last_note: string;
  created_at: string;
  updated_at: string;
  items: FileDispatchItemRecord[];
  counts: {
    total: number;
    pending: number;
    dispatching: number;
    dispatched: number;
    failed: number;
    cancelled: number;
  };
}

export type JobStreamEvent =
  | { type: 'snapshot'; job: JobRecord }
  | { type: 'log'; jobId: string; nodeId: string; chunk: string }
  | { type: 'node'; jobId: string; node: JobNodeRecord }
  | { type: 'job'; job: JobRecord };

export interface TaskLLMRecordItem {
  id: number;
  ts: string;
  model: string;
  profile_name: string;
  session_id: string;
  task_id: string;
  worker: string;
  latency_ms: number;
  input_tokens: number;
  output_tokens: number;
  cache_read: number;
  cache_write: number;
  status: string;
  error?: string;
  request_body?: string;
  response_body?: string;
  raw_request?: string;
  raw_response?: string;
}

export interface TaskModelTokenStat {
  model: string;
  calls: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
}

export interface TaskLLMProfileOption {
  id: number;
  name: string;
  model: string;
  format: string;
  is_default?: boolean;
  priority?: number;
}

export interface TaskLLMStateResponse {
  node_id: string;
  node_name: string;
  task_id: string;
  task_name: string;
  task_status: string;
  llm_profile_ids: number[];
  active_llm_profile_id: number | null;
  llm_rotate: boolean;
  llm_failover_state: string;
  llm_failover_reason: string;
  available_profiles: TaskLLMProfileOption[];
  by_model: TaskModelTokenStat[];
  context_summary: {
    enabled: boolean;
    by_worker_model: Array<Record<string, unknown>>;
    top_tasks: Array<Record<string, unknown>>;
  };
}

export interface ClusterTaskLLMRow {
  node_id: string;
  node_name: string;
  task_id: string;
  task_name: string;
  task_status: string;
  llm_profile_ids: number[];
  active_llm_profile_id: number | null;
  active_profile_name: string;
  active_model: string;
  llm_rotate: boolean;
  llm_failover_state: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  available_profiles: TaskLLMProfileOption[];
}

export interface BatchTaskLLMUpdateResult {
  node_id: string;
  node_name: string;
  task_id: string;
  ok: boolean;
  llm_profile_ids?: number[];
  active_llm_profile_id?: number | null;
  llm_rotate?: boolean;
  error?: string;
}

export interface XlsxSheetSummary {
  index: number;
  name: string;
  path: string;
  row_count: number;
  target_count: number;
  excluded_by_default: boolean;
  exclude_reason: string;
  sample_headers: string[];
}

export type HostBlockCategory = 'honeypot' | 'pure_sso' | 'manual_block';

export interface GlobalHostProfileRecord {
  host_key: string;
  category: HostBlockCategory;
  reason: string;
  source_node_name: string;
  source_task_id: string;
  source_task_name: string;
  evidence: string;
  hit_count: number;
  first_seen_at: string;
  last_seen_at: string;
}

export type CanonicalTaskStatus = 'running' | 'done' | 'paused' | 'stopped' | 'failed' | 'queued' | 'any';

export interface StatusHookRuleRecord {
  id: string;
  name: string;
  from_status: CanonicalTaskStatus;
  to_status: Exclude<CanonicalTaskStatus, 'any'>;
  enabled: boolean;
  prompt: string;
  auto_collect_after: boolean;
  skip_manual_action: boolean;
  is_builtin?: boolean;
  updated_at: string;
}

export interface StatusHookLogRecord {
  id: string;
  rule_id: string;
  rule_name: string;
  node_id: string;
  node_name: string;
  task_id: string;
  task_name: string;
  from_status: string;
  to_status: string;
  prompt_preview: string;
  status: 'pending' | 'sent' | 'retrying' | 'failed';
  error: string;
  triggered_at: string;
  completed_at: string;
}

export const PAST_INCIDENTS = [
  {
    id: 'INC-1042',
    title: 'Checkout API 503 Outage from Postgres Connection Pool Exhaustion',
    severity: 'SEV-1',
    status: 'Resolved',
    service: 'checkout-api',
    occurredAt: '2026-10-18T14:22:00Z',
    durationMinutes: 47,
    owner: 'Platform SRE',
    summary:
      'Long-running analytical queries held checkout read/write transactions open after a batch job misrouting, exhausting PgBouncer max_client_conn.',
    symptoms: [
      'HTTP 503 error rate spiked to 38% on POST /v2/checkout/confirm',
      'PgBouncer active waiting queue exceeded 450 clients',
      'p99 DB checkout latency climbed from 28ms to 12,400ms',
    ],
    rootCause:
      'Reporting backfill job accidentally pointed at the primary OLTP PgBouncer pool instead of the read-replica endpoint, saturating all 200 transaction connections.',
    resolutionSteps: [
      'Killed long-running analytical PIDs on primary Postgres via pg_terminate_backend.',
      'Re-routed reporting backfill workers back to replica-pool.internal:6432.',
      'Raised PgBouncer reserve_pool_size from 10 to 30 and enabled statement_timeout=5000ms on OLTP role.',
    ],
    preventiveActions: [
      'Enforce dedicated DB credentials per workload so reporting cannot authenticate against OLTP primary.',
      'Alert at 75% PgBouncer pool saturation.',
    ],
    tags: ['postgres', 'pgbouncer', 'connection pool exhaustion', 'checkout', '503'],
  },
  {
    id: 'INC-1038',
    title: 'Session Cache Eviction Storm on Redis Shard-02',
    severity: 'SEV-2',
    status: 'Resolved',
    service: 'auth-session-service',
    occurredAt: '2026-10-11T09:05:00Z',
    durationMinutes: 32,
    owner: 'Core Identity',
    summary:
      'Unbounded ephemeral token blobs filled Redis shard-02 memory, triggering allkeys-lru evictions and forced user re-logins.',
    symptoms: [
      '14% increase in 401 token validation failures across mobile clients',
      'Redis evicted_keys/sec jumped from 0 to 1,900/sec on shard-02',
    ],
    rootCause:
      'New OAuth PKCE flow stored full profile payloads in session keys without setting EXPIRE TTL.',
    resolutionSteps: [
      'Deployed hotfix setting 900s TTL on transient PKCE verifier keys.',
      'Ran Lua cleanup scan deleting orphaned verifier keys lacking TTL.',
      'Scaled Redis shard-02 memory tier from 8GB to 16GB.',
    ],
    preventiveActions: [
      'Added CI lint check requiring explicit TTL on all Redis SET calls.',
    ],
    tags: ['redis', 'eviction', 'cache', 'ttl', 'auth'],
  },
  {
    id: 'INC-1035',
    title: 'Webhook Delivery Failures After Edge TLS Certificate Expiry',
    severity: 'SEV-1',
    status: 'Resolved',
    service: 'webhook-ingress',
    occurredAt: '2026-09-29T00:04:00Z',
    durationMinutes: 19,
    owner: 'Edge Networking',
    summary:
      'Automated ACME renewal failed silently due to a stale DNS-01 TXT record permission, causing TLS handshake failures on webhook ingress.',
    symptoms: [
      'Partner webhook delivery success dropped to 0% with TLS_CERT_EXPIRED errors',
      'Ingress cert-manager logs reported 403 Forbidden from DNS zone API',
    ],
    rootCause:
      'IAM role rotation revoked cert-manager Route53 ChangeResourceRecordSets permission 45 days earlier.',
    resolutionSteps: [
      'Restored scoped DNS-01 IAM policy for cert-manager service account.',
      'Forced immediate CertificateRequest reconciliation and verified live TLS chain.',
    ],
    preventiveActions: [
      'Added blackbox TLS expiry alert at 14-day and 7-day thresholds.',
    ],
    tags: ['tls', 'certificate', 'expiry', 'acme', 'webhook'],
  },
  {
    id: 'INC-1029',
    title: 'CDN Origin 502 Errors During Blue/Green Ingress Rollout',
    severity: 'SEV-2',
    status: 'Resolved',
    service: 'media-cdn-gateway',
    occurredAt: '2026-09-17T16:40:00Z',
    durationMinutes: 24,
    owner: 'Traffic Engineering',
    summary:
      'Keep-alive mismatch between CDN edge and new Envoy origin proxies caused intermittent HTTP 502 Bad Gateway responses.',
    symptoms: [
      '4.2% HTTP 502 errors on static asset and thumbnail fetches',
      'Envoy logs showed upstream reset before response headers',
    ],
    rootCause:
      'Envoy idle_timeout defaulted to 5s while upstream CDN origin keep-alive pool held idle connections for 60s.',
    resolutionSteps: [
      'Configured Envoy stream_idle_timeout and common_http_protocol_options idle_timeout to 65s.',
      'Drained stale origin connections cleanly.',
    ],
    preventiveActions: [
      'Standardize origin keep-alive timeouts (> CDN pool idle timeout) in Terraform ingress module.',
    ],
    tags: ['cdn', '502', 'envoy', 'keepalive', 'ingress'],
  },
  {
    id: 'INC-1024',
    title: 'Billing Notification Delay from Kafka Consumer Group Rebalance Loop',
    severity: 'SEV-2',
    status: 'Resolved',
    service: 'billing-notifier',
    occurredAt: '2026-09-03T11:15:00Z',
    durationMinutes: 58,
    owner: 'Messaging Team',
    summary:
      'Slow PDF invoice rendering inside the Kafka poll loop exceeded max.poll.interval.ms, causing continuous consumer group rebalances.',
    symptoms: [
      'Kafka consumer lag on invoice-events grew past 120,000 messages',
      'Group coordinator logged repeated member leave/rejoin cycles every 5 minutes',
    ],
    rootCause:
      'Batch import published 50,000 multi-page invoices synchronously processed inside the Kafka message handler.',
    resolutionSteps: [
      'Reduced max.poll.records from 500 to 25 and raised max.poll.interval.ms to 600s.',
      'Scaled consumer replicas from 6 to 18 matching partition count.',
    ],
    preventiveActions: [
      'Offload heavy PDF generation to async worker queue with fast Kafka ack.',
    ],
    tags: ['kafka', 'consumer lag', 'rebalance', 'billing'],
  },
  {
    id: 'INC-1019',
    title: 'Split-Horizon DNS Failure Breaking Internal Microservice Discovery',
    severity: 'SEV-1',
    status: 'Resolved',
    service: 'core-dns',
    occurredAt: '2026-08-21T07:50:00Z',
    durationMinutes: 27,
    owner: 'Cloud Infra',
    summary:
      'CoreDNS forward rule overwrite routed *.svc.internal queries to public resolvers returning NXDOMAIN.',
    symptoms: [
      'Inter-service gRPC calls failed with UNAVAILABLE / DNS resolution failed',
      'Pod readiness probes spiked across 14 namespaces',
    ],
    rootCause:
      'ConfigMap helm merge overwrote the stub domain forward block for svc.internal.',
    resolutionSteps: [
      'Rolled back CoreDNS ConfigMap revision via ArgoCD.',
      'Flushed CoreDNS cache pods across all nodes.',
    ],
    preventiveActions: [
      'Added automated CoreDNS smoke test in staging Helm promotion pipeline.',
    ],
    tags: ['dns', 'coredns', 'nxdomain', 'service discovery'],
  },
  {
    id: 'INC-1014',
    title: 'Payment Reconciliation Worker OOMKill on Unpaginated Export',
    severity: 'SEV-3',
    status: 'Resolved',
    service: 'payment-reconciler',
    occurredAt: '2026-08-09T19:10:00Z',
    durationMinutes: 41,
    owner: 'FinOps Engineering',
    summary:
      'Monthly reconciliation job loaded an entire 30-day ledger into Node heap, exceeding the 2Gi container memory limit.',
    symptoms: [
      'Kubernetes pods restarted in CrashLoopBackOff with exit code 137 (OOMKilled)',
      'Daily settlement report delayed by 40 minutes',
    ],
    rootCause:
      'Query lacked cursor pagination when settlement volume doubled month-over-month.',
    resolutionSteps: [
      'Patched ledger export to stream rows via keyset cursor pagination (batch size 1,000).',
      'Temporarily bumped pod memory limit to 4Gi for catch-up run.',
    ],
    preventiveActions: [
      'Require streaming/cursor iteration in all batch export endpoints.',
    ],
    tags: ['oomkill', 'memory', 'kubernetes', 'pagination', 'payments'],
  },
  {
    id: 'INC-1008',
    title: 'Media Upload 403 Errors Following S3 Bucket Policy Tightening',
    severity: 'SEV-2',
    status: 'Resolved',
    service: 'media-uploads',
    occurredAt: '2026-07-28T13:30:00Z',
    durationMinutes: 16,
    owner: 'Storage Platform',
    summary:
      'Bucket policy enforcing kms:EncryptionContext rejected pre-signed PUT requests missing the x-amz-server-side-encryption header.',
    symptoms: [
      'Client file uploads failed with HTTP 403 AccessDenied from S3',
      'CloudTrail showed PutObject denied by explicit bucket policy statement',
    ],
    rootCause:
      'Security policy applied deny-unencrypted condition before pre-signed URL generator updated signed headers.',
    resolutionSteps: [
      'Updated pre-signed URL builder to enforce AES256/KMS header consistently.',
      'Applied bucket default encryption fallback while client caches rolled over.',
    ],
    preventiveActions: [
      'Test S3 policy changes in dry-run / staging upload smoke suite prior to production apply.',
    ],
    tags: ['s3', 'iam', '403', 'kms', 'uploads'],
  },
];

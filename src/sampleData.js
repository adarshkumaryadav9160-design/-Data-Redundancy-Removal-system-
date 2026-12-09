/**
 * Realistic sample dataset exercising Unique, Exact Redundant, Near Redundant,
 * False Positive (distinct entities with high similarity), and Invalid/Conflict cases.
 */
const SAMPLE_STREAM = [
  {
    external_id: 'CUST-1001',
    entity_type: 'customer',
    title: 'Alice Chen',
    email: 'alice.chen@acme-cloud.io',
    category: 'enterprise',
    content: 'Enterprise cloud storage account with multi-region replication enabled',
    amount: 499.0,
    metadata: { region: 'us-east-1', tier: 'enterprise' },
    expected: 'UNIQUE'
  },
  {
    external_id: 'TEL-2001',
    entity_type: 'telemetry',
    title: 'CPU Utilization Spike Alert',
    category: 'infrastructure',
    content: 'High CPU utilization detected on worker-node-01 exceeding 92% threshold',
    amount: 92.4,
    timestamp: '2026-12-09T10:00:00Z',
    metadata: { host: 'worker-node-01', cluster: 'prod-a' },
    expected: 'UNIQUE'
  },
  {
    external_id: 'INV-3001',
    entity_type: 'transaction',
    title: 'Monthly Cloud Backup Subscription',
    email: 'billing@northstar.dev',
    category: 'billing',
    content: 'Automated daily snapshot backup plan for production cluster',
    amount: 149.0,
    timestamp: '2026-12-09T10:05:00Z',
    metadata: { invoice_no: 'INV-3001', currency: 'USD' },
    expected: 'UNIQUE'
  },
  // Exact Redundant: identical payload with different whitespace/casing & no new external_id
  {
    entity_type: 'customer',
    title: '  ALICE CHEN  ',
    email: 'ALICE.CHEN@ACME-CLOUD.IO',
    category: 'Enterprise',
    content: 'Enterprise cloud storage account with multi-region replication enabled!',
    amount: 499,
    metadata: { tier: 'enterprise', region: 'us-east-1' },
    expected: 'EXACT_REDUNDANT'
  },
  // Near Redundant: minor typo/paraphrase on same customer email
  {
    entity_type: 'customer',
    title: 'Alice Chen',
    email: 'alice.chen@acme-cloud.io',
    category: 'enterprise',
    content: 'Enterprise cloud storage account with multi region replication enabled',
    amount: 499.0,
    metadata: { region: 'us-east-1', tier: 'enterprise' },
    expected: 'NEAR_REDUNDANT'
  },
  // False Positive 1: Same customer name & description, different person/email/region
  {
    external_id: 'CUST-1002',
    entity_type: 'customer',
    title: 'Alice Chen',
    email: 'alice.chen.uk@acme-cloud.io',
    category: 'enterprise',
    content: 'Enterprise cloud storage account with multi-region replication enabled',
    amount: 499.0,
    metadata: { region: 'eu-west-2', tier: 'enterprise' },
    expected: 'FALSE_POSITIVE'
  },
  // False Positive 2: Nearly identical CPU alert, but on worker-node-02 (numeric/host conflict!)
  {
    external_id: 'TEL-2002',
    entity_type: 'telemetry',
    title: 'CPU Utilization Spike Alert',
    category: 'infrastructure',
    content: 'High CPU utilization detected on worker-node-02 exceeding 92% threshold',
    amount: 93.1,
    timestamp: '2026-12-09T10:01:00Z',
    metadata: { host: 'worker-node-02', cluster: 'prod-a' },
    expected: 'FALSE_POSITIVE'
  },
  // False Positive 3: Same invoice description & customer, new invoice ID & amount
  {
    external_id: 'INV-3002',
    entity_type: 'transaction',
    title: 'Monthly Cloud Backup Subscription',
    email: 'billing@northstar.dev',
    category: 'billing',
    content: 'Automated daily snapshot backup plan for production cluster',
    amount: 215.5,
    timestamp: '2026-12-09T12:30:00Z',
    metadata: { invoice_no: 'INV-3002', currency: 'USD' },
    expected: 'FALSE_POSITIVE'
  },
  // Exact Redundant replay of TEL-2002
  {
    external_id: 'TEL-2002',
    entity_type: 'telemetry',
    title: 'CPU Utilization Spike Alert',
    category: 'infrastructure',
    content: 'High CPU utilization detected on worker-node-02 exceeding 92% threshold',
    amount: 93.1,
    timestamp: '2026-12-09T10:01:00Z',
    metadata: { host: 'worker-node-02', cluster: 'prod-a' },
    expected: 'EXACT_REDUNDANT'
  },
  // Conflict Invalid: existing external_id INV-3001 with completely mutated payload
  {
    external_id: 'INV-3001',
    entity_type: 'transaction',
    title: 'Voided Account Adjustment',
    email: 'fraud@unknown.org',
    category: 'refund',
    content: 'Completely unrelated mutated refund entry attempting ID hijack',
    amount: 9999.0,
    expected: 'CONFLICT_INVALID'
  },
  // Invalid schema: empty title & content
  {
    entity_type: 'record',
    title: '',
    content: '   ',
    email: 'bad-email-format',
    expected: 'INVALID'
  }
];

const LEGACY_DIRTY_DATASET = [
  {
    external_id: 'LEG-01',
    entity_type: 'document',
    title: 'Disaster Recovery Runbook',
    category: 'ops',
    content: 'Step-by-step failover procedure for primary database clusters'
  },
  {
    entity_type: 'document',
    title: 'disaster recovery runbook',
    category: 'ops',
    content: 'Step-by-step failover procedure for primary database clusters.'
  },
  {
    entity_type: 'document',
    title: 'Disaster Recovry Runbook',
    category: 'ops',
    content: 'Step by step failover procedure for primary database cluster'
  },
  {
    external_id: 'LEG-02',
    entity_type: 'document',
    title: 'Disaster Recovery Runbook v2',
    category: 'ops',
    content: 'Step-by-step failover procedure for primary database clusters in region-02'
  },
  {
    external_id: 'LEG-03',
    entity_type: 'customer',
    title: 'Marcus Vance',
    email: 'm.vance@orbital.ai',
    category: 'growth',
    content: 'AI analytics workspace subscription'
  },
  {
    entity_type: 'customer',
    title: 'Marcus Vance',
    email: 'm.vance@orbital.ai',
    category: 'growth',
    content: 'AI analytics workspace subscription'
  }
];

module.exports = {
  SAMPLE_STREAM,
  LEGACY_DIRTY_DATASET
};

import type { OfficialAdminRole, PermissionModuleId } from '../types';

export type ReportCategoryId =
  | 'pilgrims'
  | 'finance'
  | 'transport'
  | 'housing'
  | 'operations';

export type ReportId =
  // 1. تقارير الحجاج (5)
  | 'pilgrims_total'
  | 'pilgrims_by_package'
  | 'pilgrims_by_group'
  | 'pilgrims_by_status'
  | 'pilgrims_incomplete'
  // 2. التقارير المالية (5)
  | 'finance_total_due'
  | 'finance_collected'
  | 'finance_remaining'
  | 'finance_overdue'
  | 'finance_transactions'
  // 3. تقارير النقل (5)
  | 'transport_flights_manifest'
  | 'transport_tickets'
  | 'transport_buses_manifest'
  | 'transport_seat_distribution'
  | 'transport_incomplete_trips'
  // 4. تقارير السكن (4)
  | 'housing_rooms_roster'
  | 'housing_by_hotel'
  | 'housing_vacant_rooms'
  | 'housing_unassigned_pilgrims'
  // 5. التقارير التشغيلية (6)
  | 'ops_completed_tasks'
  | 'ops_overdue_tasks'
  | 'ops_department_performance'
  | 'ops_employee_performance'
  | 'ops_crm_requests'
  | 'ops_complaints_status';

export interface ReportColumnDefinition {
  key: string;
  label: string;
  defaultVisible: boolean;
  isNumeric?: boolean;
  isCurrency?: boolean;
}

export interface ReportDefinition {
  id: ReportId;
  category: ReportCategoryId;
  categoryLabel: string;
  title: string;
  description: string;
  requiredModule: PermissionModuleId;
  defaultOrientation: 'portrait' | 'landscape';
  columns: ReportColumnDefinition[];
}

export interface ReportFilterConfig {
  dateFrom: string;
  dateTo: string;
  seasonYear: string; // 'all' | '1448' | ...
  groupNumber: string; // 'all' | groupNumber
  packageName: string; // 'all' | package title
  department: string; // 'all' | department name
  status: string; // 'all' | status value
  selectedColumnKeys: string[];
  includeSummaryCards: boolean;
  includeTotalsRow: boolean;
  orientation: 'auto' | 'portrait' | 'landscape';
}

export interface SavedReportPreset {
  id: string;
  name: string;
  reportId: ReportId;
  category: ReportCategoryId;
  filters: ReportFilterConfig;
  createdBy: string;
  createdById: string;
  createdAt: string;
  updatedAt: string;
}

export interface ReportSummaryMetric {
  label: string;
  value: string | number;
  tone?: 'default' | 'positive' | 'warning' | 'danger';
}

export interface GeneratedReportDataset {
  definition: ReportDefinition;
  columns: ReportColumnDefinition[];
  rows: (string | number)[][];
  totalsRow?: (string | number)[];
  summaryCards: ReportSummaryMetric[];
  filterSummary: string;
  totalSourceRecords: number;
  matchedRecords: number;
  generatedAtIso: string;
}

export type AuditLogOutcome = 'نجاح' | 'فشل' | 'مرفوض أمنياً';

export type GovernanceCapability =
  | 'view'
  | 'create'
  | 'edit'
  | 'delete'
  | 'approve'
  | 'export'
  | 'manage_users'
  | 'view_audit_logs';

export type BackupFrequency = 'daily' | 'weekly' | 'pre_season' | 'manual_only';

export interface BackupScheduleConfig {
  id: 'backup_schedule';
  enabled: boolean;
  frequency: BackupFrequency;
  retentionCount: number; // Max snapshots kept in metadata history
  preferredHourRiyadh: number; // 0-23
  lastAutomatedBackupAt?: string;
  nextScheduledBackupAt?: string;
  updatedAt: string;
  updatedBy: string;
}

export interface SystemBackupRecord {
  id: string;
  versionLabel: string; // e.g., v2026.12.01-01
  triggerType: 'manual' | 'scheduled' | 'pre_release';
  seasonYear: string;
  createdAt: string;
  createdBy: string;
  createdByRole: OfficialAdminRole | string;
  totalCollections: number;
  totalDocuments: number;
  sizeBytes: number;
  sha256Checksum: string;
  collectionCounts: Record<string, number>;
  failedCollections: string[];
  status: 'verified' | 'partial' | 'failed';
  notes?: string;
  lastRestoreTestAt?: string;
  lastRestoreTestStatus?: 'passed' | 'failed';
  lastRestoreTestSummary?: string;
}

export interface BackupBundlePayload {
  backupVersion: string;
  backupId: string;
  versionLabel: string;
  exportedAt: string;
  seasonYear: string;
  system: string;
  sha256Checksum: string;
  summary: {
    totalCollections: number;
    totalDocuments: number;
    failedCollections: string[];
  };
  counts: Record<string, number>;
  data: Record<string, any>;
}

export interface BackupRestoreTestCollectionReport {
  collectionName: string;
  recordCount: number;
  validRecords: number;
  invalidRecords: number;
  duplicateIds: number;
  status: 'passed' | 'warning' | 'failed';
  issues: string[];
}

export interface BackupRestoreTestResult {
  testId: string;
  testedAt: string;
  testedBy: string;
  sandboxMode: true; // Always strictly non-destructive sandbox verification
  productionUntouched: true;
  backupId: string;
  versionLabel: string;
  checksumVerified: boolean;
  expectedChecksum: string;
  computedChecksum: string;
  schemaValid: boolean;
  overallStatus: 'passed' | 'failed';
  totalCollectionsTested: number;
  totalRecordsSimulated: number;
  totalInvalidRecords: number;
  collectionsReport: BackupRestoreTestCollectionReport[];
  errors: string[];
  warnings: string[];
}

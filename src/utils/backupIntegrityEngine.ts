import type {
  BackupBundlePayload,
  BackupRestoreTestCollectionReport,
  BackupRestoreTestResult,
  SystemBackupRecord,
} from '../types/reportsAndGovernance';

export const CRITICAL_BACKUP_COLLECTIONS = [
  'pilgrims',
  'packages',
  'adminUsers',
  'settings',
  'activityLogs',
  'pilgrim_journey_records',
  'crm_tickets',
  'operational_groups',
  'operational_flights',
  'operational_buses',
  'operational_hotels',
] as const;

/**
 * Deterministic canonical JSON stringify so SHA-256 checksums are stable across
 * browser and Node.js environments regardless of object key insertion order.
 */
export function canonicalStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(',')}]`;
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  const entries = keys
    .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalStringify((value as Record<string, unknown>)[k])}`);
  return `{${entries.join(',')}}`;
}

/**
 * Computes a SHA-256 hex digest using Web Crypto (browser & Node >=19) with a safe fallback.
 */
export async function computeSha256Hex(input: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const encoded = new TextEncoder().encode(input);
    const hashBuffer = await subtle.digest('SHA-256', encoded);
    return Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  // Fallback deterministic 64-hex hash if crypto.subtle is unavailable
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x27d4eb2d);
  }
  const part = `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
  return part.repeat(4);
}

/**
 * Builds a checksummed, versioned backup bundle from raw snapshot data.
 */
export async function buildVerifiedBackupBundle(params: {
  backupId?: string;
  seasonYear: string;
  collectionsData: Record<string, any[]>;
  failedCollections?: string[];
  exportedAt?: string;
}): Promise<{
  bundle: BackupBundlePayload;
  jsonString: string;
  sizeBytes: number;
}> {
  const exportedAt = params.exportedAt || new Date().toISOString();
  const dateCompact = exportedAt.slice(0, 10).replace(/-/g, '.');
  const timeShort = exportedAt.slice(11, 16).replace(':', '');
  const backupId = params.backupId || `bkp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const versionLabel = `v${dateCompact}-${timeShort}`;

  const counts: Record<string, number> = {};
  let totalDocuments = 0;
  const normalizedData: Record<string, any[]> = {};

  for (const [colName, docs] of Object.entries(params.collectionsData || {})) {
    const arr = Array.isArray(docs) ? docs : [];
    normalizedData[colName] = arr;
    counts[colName] = arr.length;
    totalDocuments += arr.length;
  }

  const sha256Checksum = await computeSha256Hex(canonicalStringify(normalizedData));

  const bundle: BackupBundlePayload = {
    backupVersion: '4.0-verified',
    backupId,
    versionLabel,
    exportedAt,
    seasonYear: params.seasonYear || '1448',
    system: 'قافلة القائم للحج والعمرة — النسخة الاحتياطية المحمية والموثقة',
    sha256Checksum,
    summary: {
      totalCollections: Object.keys(normalizedData).length,
      totalDocuments,
      failedCollections: params.failedCollections || [],
    },
    counts,
    data: normalizedData,
  };

  const jsonString = JSON.stringify(bundle, null, 2);
  const sizeBytes = new TextEncoder().encode(jsonString).byteLength;
  return { bundle, jsonString, sizeBytes };
}

/**
 * Strictly non-destructive Sandbox Restore Verification Test.
 * Loads a backup bundle into an isolated in-memory sandbox, validates:
 * 1. Structure & required metadata
 * 2. SHA-256 cryptographic checksum integrity (detects any file tampering/corruption)
 * 3. Record schema validity & duplicate document IDs per collection
 * NEVER writes to or modifies production Firestore!
 */
export async function runSandboxRestoreVerification(
  rawBundle: unknown,
  testedBy: string
): Promise<BackupRestoreTestResult> {
  const testedAt = new Date().toISOString();
  const testId = `rst_test_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const errors: string[] = [];
  const warnings: string[] = [];
  const collectionsReport: BackupRestoreTestCollectionReport[] = [];

  if (!rawBundle || typeof rawBundle !== 'object' || Array.isArray(rawBundle)) {
    return {
      testId,
      testedAt,
      testedBy,
      sandboxMode: true,
      productionUntouched: true,
      backupId: 'unknown',
      versionLabel: 'غير صالح',
      checksumVerified: false,
      expectedChecksum: '',
      computedChecksum: '',
      schemaValid: false,
      overallStatus: 'failed',
      totalCollectionsTested: 0,
      totalRecordsSimulated: 0,
      totalInvalidRecords: 0,
      collectionsReport: [],
      errors: ['ملف النسخة الاحتياطية ليس بصيغة JSON صالحة.'],
      warnings: [],
    };
  }

  const bundle = rawBundle as Partial<BackupBundlePayload>;
  const backupId = String(bundle.backupId || 'legacy_backup');
  const versionLabel = String(bundle.versionLabel || bundle.backupVersion || 'legacy');
  const expectedChecksum = String(bundle.sha256Checksum || '').trim();

  if (!bundle.data || typeof bundle.data !== 'object') {
    errors.push('حقل البيانات الرئيسي (data) مفقود أو تالف داخل ملف النسخة الاحتياطية.');
  }

  // Extract only collection array entries for checksum & sandbox restoration
  const collectionEntries: Record<string, any[]> = {};
  if (bundle.data && typeof bundle.data === 'object') {
    for (const [k, v] of Object.entries(bundle.data)) {
      if (Array.isArray(v)) {
        collectionEntries[k] = v;
      }
    }
  }

  const computedChecksum = await computeSha256Hex(canonicalStringify(collectionEntries));
  let checksumVerified = false;

  if (!expectedChecksum) {
    warnings.push('النسخة الاحتياطية بصيغة قديمة لا تحتوي على بصمة SHA-256 مسبقة؛ تم احتساب البصمة المرجعية الآن.');
    checksumVerified = true; // Legacy backup allowed with warning, whereas mismatched checksum MUST fail!
  } else if (expectedChecksum === computedChecksum) {
    checksumVerified = true;
  } else {
    checksumVerified = false;
    errors.push(
      'فشل التحقق من سلامة البيانات (SHA-256 Mismatch): تم تعديل أو تلف ملف النسخة الاحتياطية بعد إنشائه.'
    );
  }

  // Simulate isolated in-memory restoration and validate records per collection
  const sandboxStore = new Map<string, Map<string, any>>();
  let totalRecordsSimulated = 0;
  let totalInvalidRecords = 0;

  for (const [colName, docs] of Object.entries(collectionEntries)) {
    const colMap = new Map<string, any>();
    let validRecords = 0;
    let invalidRecords = 0;
    let duplicateIds = 0;
    const colIssues: string[] = [];

    docs.forEach((docItem, idx) => {
      totalRecordsSimulated++;
      if (!docItem || typeof docItem !== 'object' || Array.isArray(docItem)) {
        invalidRecords++;
        totalInvalidRecords++;
        if (colIssues.length < 5) colIssues.push(`سجل غير صالح في الفهرس ${idx}`);
        return;
      }
      const docId = String(docItem.id || '').trim();
      if (!docId) {
        invalidRecords++;
        totalInvalidRecords++;
        if (colIssues.length < 5) colIssues.push(`سجل بدون معرّف (id) في الفهرس ${idx}`);
        return;
      }
      if (colMap.has(docId)) {
        duplicateIds++;
        if (colIssues.length < 5) colIssues.push(`معرّف مكرر: ${docId}`);
      }
      // Domain-specific critical field verification
      if (colName === 'pilgrims' && !docItem.nationalId && !docItem.firstName) {
        invalidRecords++;
        totalInvalidRecords++;
        if (colIssues.length < 5) colIssues.push(`سجل حاج ناقص الهوية والاسم (${docId})`);
        return;
      }
      if (colName === 'adminUsers' && (!docItem.username || !docItem.role)) {
        invalidRecords++;
        totalInvalidRecords++;
        if (colIssues.length < 5) colIssues.push(`حساب مشرف ناقص الدور أو اسم المستخدم (${docId})`);
        return;
      }
      colMap.set(docId, { ...docItem });
      validRecords++;
    });

    sandboxStore.set(colName, colMap);

    // Cross-check declared counts if present
    if (bundle.counts && typeof bundle.counts[colName] === 'number' && bundle.counts[colName] !== docs.length) {
      colIssues.push(
        `تباين في عدد السجلات: المعلن (${bundle.counts[colName]}) مقابل الفعلي (${docs.length})`
      );
    }

    const status: 'passed' | 'warning' | 'failed' =
      invalidRecords > 0 ? 'failed' : duplicateIds > 0 || colIssues.length > 0 ? 'warning' : 'passed';

    collectionsReport.push({
      collectionName: colName,
      recordCount: docs.length,
      validRecords,
      invalidRecords,
      duplicateIds,
      status,
      issues: colIssues,
    });
  }

  // Verify presence of critical collections
  for (const crit of CRITICAL_BACKUP_COLLECTIONS) {
    if (!(crit in collectionEntries)) {
      warnings.push(`المجموعة الأساسية «${crit}» غير مضمنة في هذه النسخة.`);
    }
  }

  // Verify simulated sandbox store has expected counts
  const schemaValid = errors.length === 0 && totalInvalidRecords === 0 && sandboxStore.size > 0;
  const overallStatus: 'passed' | 'failed' = checksumVerified && schemaValid ? 'passed' : 'failed';

  return {
    testId,
    testedAt,
    testedBy,
    sandboxMode: true,
    productionUntouched: true,
    backupId,
    versionLabel,
    checksumVerified,
    expectedChecksum: expectedChecksum || computedChecksum,
    computedChecksum,
    schemaValid,
    overallStatus,
    totalCollectionsTested: collectionsReport.length,
    totalRecordsSimulated,
    totalInvalidRecords,
    collectionsReport,
    errors,
    warnings,
  };
}

/**
 * Applies retention policy to identify older backup metadata records eligible for pruning
 * while always preserving at least `minKeep` (default 5) verified versions.
 */
export function selectBackupsToPrune(
  records: SystemBackupRecord[],
  retentionCount: number
): SystemBackupRecord[] {
  const safeKeep = Math.max(3, Math.min(50, Math.floor(retentionCount || 10)));
  const sortedDesc = [...records].sort((a, b) =>
    String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
  );
  return sortedDesc.slice(safeKeep);
}
